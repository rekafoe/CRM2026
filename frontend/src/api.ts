import axios, { type AxiosProgressEvent } from 'axios';
import { calculatePrice as unifiedCalculatePrice } from './services/pricing';
import { Order, Item, PresetCategory, MaterialRow, Material, DailyReport, UserRef, OrderFile, Printer, APP_CONFIG, Customer, CustomerLegalDocument, CustomerLegalLedger, DocumentTemplate, TemplateData, OrderActivityResponse } from './types';
import { API_BASE_URL } from './config/constants';

const API_TIMEOUT_MS = Number(import.meta.env.VITE_API_TIMEOUT_MS || 20000);
/** Фото и SVG макета: 20 с обрывают загрузку, axios пишет «Нет ответа от сервера». */
const UPLOAD_TIMEOUT_MS = Number(import.meta.env.VITE_UPLOAD_TIMEOUT_MS || 600_000);

const api = axios.create({
  baseURL: API_BASE_URL,
  // Без timeout клики «зависают» на минуты, пока Railway/SQLite отвечает.
  timeout: API_TIMEOUT_MS,
});

//  Экспортируем api для использования в других компонентах
export { api };

function clearFormDataContentType(headers: unknown): void {
  const h = headers as { delete?: (name: string) => void } | Record<string, unknown> | undefined;
  if (!h) return;
  if (typeof (h as { delete?: (name: string) => void }).delete === 'function') {
    (h as { delete: (name: string) => void }).delete('Content-Type');
    return;
  }
  delete (h as Record<string, unknown>)['Content-Type'];
}

// FormData: не фиксировать Content-Type — нужен boundary (см. api/client.ts).
// Токен ставим здесь же и не подменяем headers объектом: spread AxiosHeaders возвращает application/json.
api.interceptors.request.use((config) => {
  try {
    const token = localStorage.getItem(APP_CONFIG?.storage?.token || '') || localStorage.getItem('crmToken');
    if (token) {
      const headers = config.headers as { set?: (name: string, value: string) => void } | undefined;
      if (headers && typeof headers.set === 'function') {
        headers.set('Authorization', `Bearer ${token}`);
      } else {
        config.headers = {
          ...(config.headers || {}),
          Authorization: `Bearer ${token}`,
        } as typeof config.headers;
      }
    }
  } catch { /* ignore storage */ }
  if (config.data instanceof FormData) {
    clearFormDataContentType(config.headers);
    const current = Number(config.timeout ?? API_TIMEOUT_MS);
    if (current !== 0 && (!Number.isFinite(current) || current < UPLOAD_TIMEOUT_MS)) {
      config.timeout = UPLOAD_TIMEOUT_MS;
    }
  }
  return config;
});

// Handle API errors
api.interceptors.response.use(
  (response) => response,
  (error) => {
    // Ошибки логируются через систему логирования, не через console
    if (error.response) {
      // Server responded with error status
      const message = error.response.data?.message || error.response.data?.error || error.response.statusText || 'Ошибка сервера';
      const wrapped = new Error(`${error.response.status}: ${message}`) as Error & {
        status?: number;
        responseData?: unknown;
      };
      wrapped.status = error.response.status;
      wrapped.responseData = error.response.data;
      throw wrapped;
    }
    const code = String(error?.code || '');
    const rawMessage = String(error?.message || '');
    if (code === 'ECONNABORTED' || code === 'ETIMEDOUT' || /timeout/i.test(rawMessage)) {
      throw new Error('Сервер не успел ответить. Повторите загрузку.');
    }
    if (error.request) {
      // Request was made but no response received
      throw new Error('Нет ответа от сервера');
    }
    throw new Error(error.message || 'Неизвестная ошибка');
  }
);

export function setAuthToken(token?: string) {
  if (token) {
    try { if (APP_CONFIG?.storage?.token) localStorage.setItem(APP_CONFIG.storage.token, token); } catch {}
    localStorage.setItem('crmToken', token);
    // backward-compat for older clients
    localStorage.setItem('api_token', token);
  } else {
    try { if (APP_CONFIG?.storage?.token) localStorage.removeItem(APP_CONFIG.storage.token); } catch {}
    localStorage.removeItem('crmToken');
    localStorage.removeItem('api_token');
  }
}

export const getOrders = (params?: {
  all?: boolean;
  issued_on?: string;
  /** YYYY-MM-DD — только заказы за день (иначе бэкенд отдаёт всю историю → UI «не кликается») */
  date?: string;
  poolActiveOnly?: boolean;
  department_id?: number;
  light?: boolean;
  limit?: number;
}) => {
  const p: Record<string, string> = {};
  if (params?.all) p.all = '1';
  if (params?.issued_on) p.issued_on = params.issued_on.slice(0, 10);
  if (params?.date) p.date = params.date.slice(0, 10);
  if (params?.poolActiveOnly) p.poolActiveOnly = '1';
  if (params?.department_id != null) p.department_id = String(params.department_id);
  if (params?.light) p.light = '1';
  if (params?.limit != null) p.limit = String(params.limit);
  return api.get<Order[]>('/orders', { params: Object.keys(p).length ? p : undefined });
};

/** Маркер «последний заказ с сайта»: при обращении к orderpool API с printcore.by бэкенд обновляет значение; при изменении — принудительно обновляем список в Order Pool */
export const getOrderPoolSync = () =>
  api.get<{ lastWebsiteOrderAt: number }>('/orders/pool-sync');
export const getOrderById = (id: number) =>
  api.get<Order>(`/orders/${id}`);
export const createOrder = (dateOrParams?: string | { date?: string; payment_channel?: 'cash' | 'invoice' | 'not_cashed' | 'internal' }) => {
  const body = typeof dateOrParams === 'string' ? { date: dateOrParams } : (dateOrParams ?? {});
  return api.post<Order>('/orders', body);
};
export const updateOrderStatus = (id: number, status: number, cancelReason?: string) =>
  api.put<Order>(`/orders/${id}/status`, { status, ...(cancelReason ? { cancel_reason: cancelReason } : {}) });
export const updateOrderCustomer = (id: number, customer_id: number | null) =>
  api.put<Order>(`/orders/${id}/customer`, { customer_id });
/** Скидка на заказ: 0, 5, 10, 15, 20, 25 (%) */
export const updateOrderDiscount = (orderId: number, discount_percent: number) =>
  api.put<Order>(`/orders/${orderId}/discount`, { discount_percent });
/** Применить промокод к существующему заказу (например printmore2026, sorry30) */
export const applyOrderPromoCode = (orderId: number, code: string) =>
  api.post<{ order: Order; promoCode: string; discountPercent: number }>(
    `/orders/${orderId}/promo-code`,
    { code },
  );
/** Канал оплаты: cash (касса), invoice (счёт), not_cashed, internal (внутренние работы) */
export const updateOrderPaymentChannel = (orderId: number, payment_channel: 'cash' | 'invoice' | 'not_cashed' | 'internal') =>
  api.put<Order>(`/orders/${orderId}/payment-channel`, { payment_channel });
/** Примечания к заказу */
export const updateOrderNotes = (orderId: number, notes: string | null) =>
  api.put<Order>(`/orders/${orderId}/notes`, { notes });
/** Контактёр и ответственный */
export const updateOrderAssignees = (orderId: number, data: { contact_user_id?: number | null; responsible_user_id?: number | null }) =>
  api.put<Order>(`/orders/${orderId}/assignees`, data);
/** Операторы, работающие в указанную дату (по user_shifts) */
export const getOperatorsToday = (date?: string) =>
  api.get<Array<{ id: number; name: string }>>('/users/operators-today', { params: date ? { date } : {} });

export type AssignableUser = { id: number; name: string; department_id?: number | null };
export type AssignableUsersResponse = {
  onShift: AssignableUser[];
  all: AssignableUser[];
};

/** Список для назначения: в смене + все (любой авторизованный) */
export const getAssignableUsers = (params?: { date?: string; department_id?: number | null }) =>
  api.get<AssignableUsersResponse>('/users/assignable', {
    params: {
      date: params?.date || undefined,
      department_id:
        params?.department_id != null && Number(params.department_id) > 0
          ? params.department_id
          : undefined,
    },
  });

export type OrderTransferPayload =
  | { mode: 'colleague'; userId: number; transferContact?: boolean }
  | {
      mode: 'pavilion';
      department_id: number;
      contact_user_id?: number | null;
      responsible_user_id?: number | null;
      executor_user_id?: number | null;
    };

/** Передача заказа коллеге или в другой павильон */
export const transferOrder = (orderId: number, data: OrderTransferPayload) =>
  api.post<Order>(`/orders/${orderId}/transfer`, data);

export type InboxNotification = {
  id: number;
  userId: number;
  type: string;
  title: string;
  message: string;
  payload: Record<string, unknown> | null;
  actorUserId: number | null;
  isRead: boolean;
  createdAt: string;
  readAt: string | null;
};

export const getInboxNotifications = (params?: { unread_only?: boolean; limit?: number }) =>
  api.get<{ items: InboxNotification[]; unreadCount: number }>('/notifications/inbox', {
    params: {
      unread_only: params?.unread_only ? '1' : undefined,
      limit: params?.limit,
    },
  });

export const getInboxUnreadCount = () =>
  api.get<{ unreadCount: number }>('/notifications/inbox/unread-count');

export const markInboxNotificationsRead = (ids?: number[]) =>
  api.post<{ changed: number; unreadCount: number }>('/notifications/inbox/mark-read', {
    ids,
  });

// Order Pool helpers
export const reassignOrderByNumber = (number: string, userId: number) =>
  api.post(`/orders/reassign/${encodeURIComponent(number)}`, { userId });

/** Возврат заказа в пул без отмены: снимает ответственного и оставляет заказ активным. */
export const unassignOrderByNumber = (number: string) =>
  api.post(`/orders/unassign/${encodeURIComponent(number)}`, {});

/** Мягкая отмена заказа (источник любой: сайт, Telegram, Mini App, CRM). Запись остаётся в БД с is_cancelled. */
export const cancelOnlineOrder = (id: number, cancelReason: string) =>
  api.post(`/orders/${id}/cancel-online`, { cancel_reason: cancelReason });

export const getOrderActivity = (id: number) =>
  api.get<OrderActivityResponse>(`/orders/${id}/activity`);

export type OrderCostExpense = {
  kind: 'material' | 'print' | 'design';
  title: string;
  quantity: number | null;
  amount: number;
};

export type OrderCostLine = {
  itemId: number;
  title: string;
  quantity: number;
  revenue: number;
  expense: number;
  base: number;
  contactPercent: number;
  responsiblePercent: number;
  executorPercent: number;
  contactAmount: number;
  responsibleAmount: number;
  executorAmount: number;
  contactAssigned: boolean;
  responsibleAssigned: boolean;
  executorAssigned: boolean;
};

export type OrderCostSheet = {
  orderId: number;
  rates: { contact: number; responsible: number };
  expenses: OrderCostExpense[];
  expensesTotal: number;
  lines: OrderCostLine[];
  totals: {
    revenue: number;
    expense: number;
    base: number;
    contact: number;
    responsible: number;
    executor: number;
  };
};

export const getOrderCostSheet = (id: number) =>
  api.get<OrderCostSheet>(`/orders/${id}/cost-sheet`);

/** Выдать заказ: 100% остатка → предоплата, debt_closed, статус 7. issued_on — дата выдачи (YYYY-MM-DD), чтобы заказ попал в «Выданные заказы» за выбранный день. */
export const issueOrder = (id: number, issuedOn?: string) =>
  api.post<Order>(`/orders/${id}/issue`, issuedOn ? { issued_on: issuedOn.slice(0, 10) } : {});

export const addOrderItem = (id: number, item: Omit<Item, 'id'>) =>
  api.post<Item>(`/orders/${id}/items`, item);

/** Полное удаление строки заказа из БД: только роль admin и только если заказ уже отменён (is_cancelled). */
export const deleteOrder = (id: number, deleteReason: string) =>
  api.delete(`/orders/${id}`, {
    data: { delete_reason: deleteReason },
    params: { delete_reason: deleteReason }, // fallback: некоторые прокси обрезают body у DELETE
  });
export const deleteOrderItem = (orderId: number, itemId: number) =>
  api.delete(`/orders/${orderId}/items/${itemId}`);
/** При обновлении params передаётся частично (слияние на бэкенде) */
export const updateOrderItem = (
  orderId: number,
  itemId: number,
  data: Partial<Omit<Item, 'params'>> & { params?: Partial<Item['params']> }
) => api.patch(`/orders/${orderId}/items/${itemId}`, data);

export const getMaterials = () => api.get<Material[]>('/materials');
export const saveMaterial = (mat: Partial<Material>) =>
  api.post<Material[]>('/materials', mat);

// Paper Types API
export const getPaperTypes = () => {
  // Используем кэширование для типов бумаги
  const cacheKey = 'paper-types';
  const cached = localStorage.getItem(cacheKey);
  if (cached) {
    const { data, timestamp } = JSON.parse(cached);
    // Кэш на 10 минут
    if (Date.now() - timestamp < 600000) {
      return Promise.resolve({ data });
    }
  }
  
  return api.get('/paper-types').then(response => {
    // Сохраняем в кэш
    localStorage.setItem(cacheKey, JSON.stringify({
      data: response.data,
      timestamp: Date.now()
    }));
    return response;
  });
};
export const createPaperType = (paperType: any) => api.post('/paper-types', paperType);
export const updatePaperType = (id: number, paperType: any) => api.put(`/paper-types/${id}`, paperType);
export const deletePaperType = (id: number) => api.delete(`/paper-types/${id}`);
export const addPrintingPrice = (priceData: any) => api.post('/paper-types/prices', priceData);
export const deletePrintingPrice = (id: number) => api.delete(`/paper-types/prices/${id}`);
export const findPaperTypeByMaterial = (materialName: string) => 
  api.get(`/paper-types/find/by-material?materialName=${encodeURIComponent(materialName)}`);
export const getPrintingPrice = (paperTypeId: number, density: number) => 
  api.get(`/paper-types/prices/lookup?paper_type_id=${paperTypeId}&density=${density}`);
export const deleteMaterial = (id: number) => api.delete(`/materials/${id}`);
export type SpendMaterialPayload = {
  materialId: number;
  delta: number;
  reason?: string;
  orderId?: number;
  supplier_id?: number;
  delivery_number?: string;
  invoice_number?: string;
  delivery_date?: string;
  delivery_notes?: string;
  notes?: string;
};

export const spendMaterial = (payload: SpendMaterialPayload) =>
  api.post<Material>('/materials/spend', payload);
export const getMaterialMoves = (params?: { materialId?: number; orderId?: number; user_id?: number; from?: string; to?: string }) =>
  api.get('/materials/moves', { params });
export const getLowStock = () => api.get<Material[]>('/materials/low-stock');
export const getMaterialTop = (params?: { from?: string; to?: string; limit?: number }) => api.get('/materials/report/top', { params });
export const getMaterialForecast = () => api.get('/materials/report/forecast');

export const getProductMaterials = (cat: string, desc: string) =>
  api.get<MaterialRow[]>(`/product-materials/${encodeURIComponent(cat)}/${encodeURIComponent(desc)}`);
export const saveProductMaterials = (cfg: {
  presetCategory: string;
  presetDescription: string;
  materials: { materialId: number; qtyPerItem: number }[];
}) => api.post('/product-materials', cfg);
export const getDailyReports = (params?: { user_id?: number | ''; from?: string; to?: string; current_user_id?: number; show_all?: boolean }) =>
  api.get<DailyReport[]>('/daily-reports', { params });

export const getCurrentUser = () =>
  api.get<{ id: number; name: string; role: string; department_id?: number | null; signing_basis?: string; name_genitive?: string }>('/auth/me');

// === ДЕПАРТАМЕНТЫ ===
export interface Department {
  id: number;
  name: string;
  description?: string | null;
  sort_order?: number;
  created_at?: string;
  code?: string | null;
  address?: string | null;
  is_pickup_point?: number | boolean;
  is_active?: number | boolean;
}

export const getDepartments = () => api.get<Department[]>('/departments');
export const createDepartment = (data: {
  name: string;
  description?: string;
  sort_order?: number;
  code?: string | null;
  address?: string | null;
  is_pickup_point?: boolean;
  is_active?: boolean;
}) => api.post<Department>('/departments', data);
export const updateDepartment = (
  id: number,
  data: {
    name?: string;
    description?: string;
    sort_order?: number;
    code?: string | null;
    address?: string | null;
    is_pickup_point?: boolean;
    is_active?: boolean;
  }
) => api.put<Department>(`/departments/${id}`, data);
export const deleteDepartment = (id: number) => api.delete(`/departments/${id}`);

// === РАСХОДЫ ===
export type ExpenseCategoryKind = 'opex' | 'cogs' | 'other';

export interface ExpenseCategory {
  id: number;
  name: string;
  kind: ExpenseCategoryKind;
  sort_order: number;
  is_active: number | boolean;
  created_at?: string;
}

export interface Expense {
  id: number;
  department_id: number | null;
  category_id: number;
  amount: number;
  currency: string;
  expense_date: string;
  title: string | null;
  notes: string | null;
  created_by: number | null;
  recurring_monthly?: number | boolean;
  recurring_source_id?: number | null;
  created_at?: string;
  updated_at?: string;
  category_name?: string;
  department_name?: string | null;
  created_by_name?: string | null;
}

export interface ExpenseSummaryByCategory {
  category_id: number;
  category_name: string;
  kind: string;
  total: number;
  count: number;
}

export interface ExpenseSummary {
  by_department: Array<{
    department_id: number | null;
    department_name: string;
    total: number;
  }>;
  by_category?: ExpenseSummaryByCategory[];
  company_wide: number;
  total: number;
}

export const getExpenseCategories = (activeOnly = true) =>
  api.get<{ categories: ExpenseCategory[] }>('/expenses/categories', {
    params: { active: activeOnly ? '1' : '0' },
  });

export const createExpenseCategory = (data: {
  name: string;
  kind?: ExpenseCategoryKind;
  sort_order?: number;
  is_active?: boolean;
}) => api.post<ExpenseCategory>('/expenses/categories', data);

export const updateExpenseCategory = (
  id: number,
  data: Partial<{ name: string; kind: ExpenseCategoryKind; sort_order: number; is_active: boolean }>
) => api.put<ExpenseCategory>(`/expenses/categories/${id}`, data);

export const getExpenses = (params?: {
  date_from?: string;
  date_to?: string;
  department_id?: number | 'company' | null;
  category_id?: number;
}) => {
  const query: Record<string, string | number> = {};
  if (params?.date_from) query.date_from = params.date_from;
  if (params?.date_to) query.date_to = params.date_to;
  if (params?.category_id) query.category_id = params.category_id;
  if (params?.department_id === null || params?.department_id === 'company') {
    query.department_id = 'company';
  } else if (params?.department_id) {
    query.department_id = params.department_id;
  }
  return api.get<{ expenses: Expense[] }>('/expenses', { params: query });
};

export const createExpense = (data: {
  department_id?: number | null;
  category_id: number;
  amount: number;
  currency?: string;
  expense_date: string;
  title?: string | null;
  notes?: string | null;
  recurring_monthly?: boolean;
}) => api.post<Expense>('/expenses', data);

export const updateExpense = (
  id: number,
  data: Partial<{
    department_id: number | null;
    category_id: number;
    amount: number;
    currency: string;
    expense_date: string;
    title: string | null;
    notes: string | null;
    recurring_monthly: boolean;
  }>
) => api.put<Expense>(`/expenses/${id}`, data);

export const deleteExpense = (id: number) => api.delete(`/expenses/${id}`);

export const getExpenseSummary = (params?: { date_from?: string; date_to?: string }) =>
  api.get<ExpenseSummary>('/expenses/summary', { params });

// === УПРАВЛЕНИЕ ПОЛЬЗОВАТЕЛЯМИ ===
export interface User {
  id: number;
  name: string;
  email: string;
  role: string;
  created_at: string;
  has_api_token?: boolean;
  department_id?: number | null;
  department_name?: string | null;
  /** Почасовая ставка, BYN/час */
  hourly_rate?: number | null;
  /** Доверенность, устав и т.п. Пусто — в документ основание не попадает. */
  signing_basis?: string | null;
  /** ФИО в родительном падеже для оборота «в лице». Пусто — в документ не попадает. */
  name_genitive?: string | null;
}

export const getAllUsers = () => api.get<User[]>('/users/all');
export const createUser = (user: {
  name: string;
  email: string;
  password: string;
  role: string;
  department_id?: number | null;
  hourly_rate?: number | null;
  signing_basis?: string | null;
  name_genitive?: string | null;
}) => api.post<User>('/users', user);
export const updateUser = (
  id: number,
  user: {
    name: string;
    email: string;
    role: string;
    department_id?: number | null;
    hourly_rate?: number | null;
    signing_basis?: string | null;
    name_genitive?: string | null;
  },
) => api.put(`/users/${id}`, user);
export const deleteUser = (id: number) => api.delete(`/users/${id}`);
export const resetUserToken = (id: number) => api.post<{ api_token: string }>(`/users/${id}/reset-token`);
export const changeUserPassword = (id: number, password: string) =>
  api.put<{ message: string }>(`/users/${id}/password`, { password });

export const deleteDailyReport = (reportId: number) => api.delete(`/daily-reports/${reportId}`);

// Получение полного отчёта с заказами
export const getFullDailyReport = (reportDate: string, userId?: number) => 
  api.get<DailyReport>(`/daily-reports/full/${reportDate}${userId ? `?user_id=${userId}` : ''}`);

// Сохранение полного отчёта
export const saveFullDailyReport = (report: DailyReport) =>
  api.post<DailyReport>('/daily-reports/full', report);

// Параметры периода аналитики: либо period (дни), либо date_from + date_to (YYYY-MM-DD)
export type AnalyticsPeriodParams = { period?: string; date_from?: string; date_to?: string };
export type AnalyticsQueryParams = AnalyticsPeriodParams & { department_id?: number };

// === АНАЛИТИКА ПРОДУКТОВ ===
export const getProductPopularityAnalytics = (params?: AnalyticsQueryParams & { limit?: string }) =>
  api.get<{
    period: { days: number; startDate: string };
    productPopularity: Array<{
      product_type: string;
      order_count: number;
      total_quantity: number;
      total_revenue: number;
      avg_price: number;
      last_order_date: string;
    }>;
    categoryStats: Array<{
      category: string;
      order_count: number;
      total_quantity: number;
      total_revenue: number;
    }>;
    productTrends: Array<{
      date: string;
      product_type: string;
      daily_orders: number;
      daily_revenue: number;
    }>;
    averageOrderValue: Array<{
      product_type: string;
      avg_order_value: number;
      orders_with_product: number;
    }>;
  }>('/reports/analytics/products/popularity', { params });

// === ФИНАНСОВАЯ АНАЛИТИКА ===
export const getFinancialProfitabilityAnalytics = (params?: AnalyticsQueryParams) =>
  api.get<{
    period: { days: number; startDate: string };
    productProfitability: Array<{
      product_type: string;
      total_revenue: number;
      order_count: number;
      avg_order_value: number;
      total_items: number;
    }>;
    paymentAnalysis: {
      online_orders: number;
      offline_orders: number;
      telegram_orders: number;
      invoice_orders?: number;
      online_revenue: number;
      offline_revenue: number;
      telegram_revenue: number;
      invoice_revenue?: number;
      avg_payment_amount: number;
    };
    prepaymentAnalysis: {
      paid_prepayments: number;
      pending_prepayments: number;
      total_paid_prepayment: number;
      total_pending_prepayment: number;
      avg_paid_prepayment: number;
    };
    avgCheckTrend?: Array<{
      date: string;
      orders_count: number;
      total_revenue: number;
      avg_check: number;
    }>;
    avgCheckSummary?: {
      current_avg_check: number;
      current_orders_count: number;
      previous_avg_check: number;
      previous_orders_count: number;
      trend_percent: number | null;
    };
  }>('/reports/analytics/financial/profitability', { params });

// === АНАЛИТИКА СТАТУСОВ ЗАКАЗОВ ===
export const getOrderStatusFunnelAnalytics = (params?: AnalyticsQueryParams) =>
  api.get<{
    period: { days: number; startDate: string };
    statusFunnel: Array<{
      status_name: string;
      status: number;
      count: number;
      total_amount: number;
      avg_amount: number;
    }>;
    statusConversion: Array<{
      date: string;
      confirmed_orders: number;
      in_progress_orders: number;
      ready_orders: number;
      completed_orders: number;
      total_created: number;
    }>;
    avgProcessingTime: {
      avg_hours_to_complete: number;
      completed_orders: number;
    };
    cancellationReasons: {
      cancelled_count: number;
      cancelled_amount: number;
    };
  }>('/reports/analytics/orders/status-funnel', { params });

export const getYearlyRevenue = (params?: { department_id?: number }) =>
  api.get<{
    department_id: number | null;
    total_revenue: number;
    total_orders: number;
    by_month: Array<{ month: string; orders: number; revenue: number }>;
  }>('/reports/analytics/revenue/yearly', { params });

export const getRevenueByLocation = (params?: AnalyticsPeriodParams & { by_month?: boolean }) =>
  api.get<{
    period: { startDate: string; endDate?: string };
    locations: Array<{ department_id: number; name: string; orders?: number; revenue: number }>;
    unassigned: number;
    company_total: number;
    by_month?: Array<{ month: string; orders: number; revenue: number }>;
  }>('/reports/analytics/revenue/by-location', {
    params: params?.by_month ? { ...params, by_month: '1' } : params,
  });

export const getPnL = (params?: AnalyticsPeriodParams & {
  department_id?: number;
  include_payroll?: boolean;
  include_cogs?: boolean;
}) =>
  api.get<{
    period: { startDate: string; endDate?: string };
    department_id: number | null;
    locations: Array<{
      department_id: number;
      name: string;
      revenue: number;
      expenses: number;
      expenses_total?: number;
      opex?: number;
      tax?: number;
      payroll?: number;
      cogs?: number;
      by_category?: Array<{ category_id: number | null; category_name: string; kind: string; amount: number }>;
      result: number;
    }>;
    company_wide: {
      expenses: number;
      expenses_total?: number;
      opex?: number;
      tax?: number;
      payroll?: number;
      cogs?: number;
      by_category?: Array<{ category_id: number | null; category_name: string; kind: string; amount: number }>;
    };
    unassigned_revenue: number;
    totals: {
      revenue: number;
      expenses: number;
      expenses_total?: number;
      payroll?: number;
      cogs?: number;
      result: number;
    };
  }>('/reports/analytics/pnl', {
    params: {
      ...params,
      include_payroll: params?.include_payroll ? '1' : '0',
      include_cogs: params?.include_cogs ? '1' : '0',
    },
  });

export const getLocationProfitability = (params?: AnalyticsPeriodParams & { trend_months?: number }) =>
  api.get<any>('/reports/analytics/location-profitability', { params, timeout: 60000 });

export const getCompanyFinancialSummary = (params?: AnalyticsPeriodParams & { months?: number }) =>
  api.get<any>('/reports/analytics/company-summary', { params, timeout: 60000 });

export const getAnalyticsOrdersList = (params?: AnalyticsQueryParams & { status?: string; reason_filter?: string; limit?: number; offset?: number }) =>
  api.get<{
    period: { startDate: string; endDate?: string };
    filters: { status: string; reason_filter?: string | null; department_id: number | null; limit: number; offset: number };
    summary: { total_orders: number; total_revenue: number };
    orders: Array<{
      id: number;
      number: string;
      status: number;
      created_at: string;
      prepayment_status?: string | null;
      prepayment_status_label?: string;
      payment_method?: string | null;
      payment_channel?: string | null;
      prepayment_amount: number;
      discount_percent: number;
      user_id?: number | null;
      user_name?: string | null;
      order_total: number;
    }>;
  }>('/reports/analytics/orders/list', { params });

export const getAnalyticsOrderReasons = (params?: AnalyticsQueryParams) =>
  api.get<{
    period: { startDate: string; endDate?: string };
    department_id: number | null;
    cancellation_total: number;
    delayed_total: number;
    cancellation_reasons: Array<{ reason: string; reason_code: string; count: number; percent: number }>;
    delay_reasons: Array<{ reason: string; reason_code: string; count: number; percent: number }>;
    notes?: string;
  }>('/reports/analytics/orders/reasons', { params });

export const getReasonPresetsSettings = () =>
  api.get<{
    delete: string[];
    status_cancel: string[];
    online_cancel: string[];
  }>('/reports/analytics/reason-presets');

export const updateReasonPresetsSettings = (payload: {
  delete: string[];
  status_cancel: string[];
  online_cancel: string[];
}) =>
  api.put('/reports/analytics/reason-presets', payload);

// === АНАЛИТИКА ЭФФЕКТИВНОСТИ МЕНЕДЖЕРОВ ===
export const getManagerEfficiencyAnalytics = (params?: AnalyticsQueryParams) =>
  api.get<{
    period: { days: number; startDate: string };
    managerEfficiency: Array<{
      user_id: number;
      user_name: string;
      total_orders: number;
      completed_orders: number;
      cancelled_orders: number;
      total_revenue: number;
      avg_order_value: number;
      avg_processing_hours: number;
      active_days: number;
      last_order_date: string;
    }>;
    managerDailyStats: Array<{
      user_id: number;
      date: string;
      daily_orders: number;
      daily_revenue: number;
      daily_completed: number;
    }>;
    managerConversion: Array<{
      user_id: number;
      user_name: string;
      confirmed_orders: number;
      completed_orders: number;
      total_orders: number;
      conversion_rate: number;
    }>;
  }>('/reports/analytics/managers/efficiency', { params });

// === ABC-АНАЛИЗ МАТЕРИАЛОВ ===
export const getMaterialsABCAnalytics = (params?: AnalyticsQueryParams) =>
  api.get<{
    period: { days: number; startDate: string };
    abcAnalysis: Array<{
      material_id: number;
      material_name: string;
      category_name: string;
      total_consumed: number;
      total_cost: number;
      usage_days: number;
      last_usage: string;
      avg_daily_consumption: number;
      cumulative_cost: number;
      cumulative_percentage: number;
      abc_class: string;
      abc_description: string;
    }>;
    abcSummary: {
      A: { count: number; total_cost: number; percentage: number };
      B: { count: number; total_cost: number; percentage: number };
      C: { count: number; total_cost: number; percentage: number };
    };
    categoryAnalysis: Array<{
      category_name: string;
      materials_count: number;
      total_consumed: number;
      total_cost: number;
      avg_consumption: number;
    }>;
    totalMaterials: number;
    totalCost: number;
  }>('/reports/analytics/materials/abc-analysis', { params });

// === ВРЕМЕННАЯ АНАЛИТИКА ===
export const getTimePeakHoursAnalytics = (params?: AnalyticsQueryParams) =>
  api.get<{
    period: { days: number; startDate: string };
    hourlyAnalysis: Array<{
      hour: string;
      orders_count: number;
      total_revenue: number;
      avg_order_value: number;
      active_days: number;
    }>;
    weekdayHourlyAnalysis: Array<{
      weekday: string;
      hour: string;
      orders_count: number;
      total_revenue: number;
    }>;
    peakPeriods: {
      peakHour: { hour: string; orders_count: number };
      peakWeekday: { weekday: string; orders_count: number; total_revenue: number };
      busiestTimeSlot: { hour: string; orders_count: number };
    };
    timeOfDayTrends: {
      morning: number;
      afternoon: number;
      evening: number;
      night: number;
    };
  }>('/reports/analytics/time/peak-hours', { params });

// Дублирование заказа
export const duplicateOrder = (orderId: number) => 
  api.post<Order>(`/orders/${orderId}/duplicate`);

export const getDailyReportByDate = (date: string, userId?: number) =>
  api.get<DailyReport>(`/daily-reports/${date}`, {
    params: userId ? { user_id: userId } : undefined
  });
export const updateDailyReport = (
  date: string,
  data: {
    orders_count?: number;
    total_revenue?: number;
    cash_actual?: number;
    user_id?: number;
  },
  userId?: number
) =>
  api.patch<DailyReport>(`/daily-reports/${date}`, data, {
    params: userId ? { user_id: userId } : undefined
  });

export const getPresets = () => api.get<PresetCategory[]>('/presets');
export const getUsers = () => api.get<UserRef[]>('/users');
export const createDailyReport = (data: { report_date: string; user_id?: number; orders_count?: number; total_revenue?: number }) =>
  api.post<DailyReport>('/daily-reports', data);

// Earnings API
export const getCustomCalculatorPercent = () =>
  api.get<{ operatorPercent: number }>('/earnings/custom-calculator-percent');
export const updateCustomCalculatorPercent = (operatorPercent: number) =>
  api.put<{ operatorPercent: number }>('/earnings/custom-calculator-percent', { operatorPercent });
export const getRoleOrderPercents = () =>
  api.get<{ contactPercent: number; responsiblePercent: number }>('/earnings/role-order-percents');
export const updateRoleOrderPercents = (payload: { contactPercent: number; responsiblePercent: number }) =>
  api.put<{ contactPercent: number; responsiblePercent: number }>('/earnings/role-order-percents', payload);
export const getMyEarnings = (params?: { month?: string }) =>
  api.get('/earnings/me', { params });
export const getAdminEarnings = (params?: {
  month?: string;
  history_months?: number;
  department_id?: number;
  year_payout?: 0 | 1;
}) => api.get('/earnings/admin', { params });
export type AdminEarningsOrderLine = {
  itemId: number;
  itemType: string;
  itemName: string;
  itemTotal: number;
  percent: number;
  amount: number;
  earnedDate: string;
  earningType?: string;
};
export type AdminEarningsOrderRow = {
  orderId: number;
  orderNumber: string;
  statusId: number;
  statusName: string;
  source?: string | null;
  linesCount: number;
  amount: number;
  itemsBase: number;
  avgPercent: number;
  firstEarnedDate?: string;
  lastEarnedDate?: string;
  lines: AdminEarningsOrderLine[];
};
export type SalesManagerOrderLine = {
  orderId: number;
  number: string;
  customerId: number;
  customerName: string;
  orderDate: string;
  total: number;
};
export type SalesManagerOutput = {
  userId: number;
  name: string;
  departmentId: number | null;
  clients: number;
  turnover: number;
  steps: number;
  bonus: number;
  remainder: number;
  untilNext: number;
  orders: SalesManagerOrderLine[];
};
export const getSalesManagerOutput = (params?: { month?: string; department_id?: number }) =>
  api.get<{ month: string; step: number; bonusPerStep: number; managers: SalesManagerOutput[] }>(
    '/earnings/sales-output',
    { params },
  );
export const getAdminEarningsOrders = (params: { user_id: number; month: string }) =>
  api.get<{
    userId: number;
    userName: string;
    month: string;
    total: number;
    ordersCount: number;
    orders: AdminEarningsOrderRow[];
  }>('/earnings/admin/orders', { params });
export const getDailyEarnings = (date: string, userId?: number) =>
  api.get('/earnings/daily', { params: userId ? { date, user_id: userId } : { date } });

// Penalties API (earnings)
export interface Penalty {
  id: number;
  userId: number;
  amount: number;
  reason: string;
  penaltyDate: string;
  orderId?: number;
  createdAt?: string;
  createdBy?: number;
}
export const getPenalties = (params: { user_id: number; month?: string }) =>
  api.get<{ month: string; userId: number; totalPenalties: number; penalties: Penalty[] }>('/earnings/penalties', { params });
export const createPenalty = (data: { user_id: number; amount: number; reason?: string; penalty_date?: string; order_id?: number }) =>
  api.post<Penalty>('/earnings/penalties', data);
export const updatePenalty = (id: number, data: { amount?: number; reason?: string; penalty_date?: string }) =>
  api.patch<Penalty>(`/earnings/penalties/${id}`, data);
export const deletePenalty = (id: number) => api.delete(`/earnings/penalties/${id}`);

// Bonuses API (earnings)
export interface Bonus {
  id: number;
  userId: number;
  amount: number;
  reason: string;
  bonusDate: string;
  orderId?: number;
  createdAt?: string;
  createdBy?: number;
}
export const getBonuses = (params: { user_id: number; month?: string }) =>
  api.get<{ month: string; userId: number; totalBonuses: number; bonuses: Bonus[] }>('/earnings/bonuses', { params });
export const createBonus = (data: { user_id: number; amount: number; reason?: string; bonus_date?: string; order_id?: number }) =>
  api.post<Bonus>('/earnings/bonuses', data);
export const updateBonus = (id: number, data: { amount?: number; reason?: string; bonus_date?: string }) =>
  api.patch<Bonus>(`/earnings/bonuses/${id}`, data);
export const deleteBonus = (id: number) => api.delete(`/earnings/bonuses/${id}`);

// Shifts API
export const getShifts = (params?: { user_id?: number; month?: string; date?: string }) =>
  api.get('/shifts', { params });
export const createShift = (data: { user_id?: number; date?: string; hours: number; comment?: string }) =>
  api.post('/shifts', data);
export const updateShift = (id: number, data: { hours?: number; comment?: string; date?: string }) =>
  api.put(`/shifts/${id}`, data);

export const getOrderStatuses = () => api.get<Array<{ id: number; name: string; color?: string; code?: string | null; sort_order: number }>>('/order-statuses');

// Files API
export const listOrderFiles = (orderId: number) => api.get<OrderFile[]>(`/orders/${orderId}/files`);
/** Загрузка через fetch. orderItemId — привязка к позиции заказа (null = общие макеты). */
export const uploadOrderFile = async (orderId: number, file: File, orderItemId?: number | null): Promise<{ data: OrderFile }> => {
  const base = api.defaults.baseURL || API_BASE_URL || '/api';
  const fullUrl = (base.startsWith('http') ? base : `${typeof window !== 'undefined' ? window.location.origin : ''}${base}`).replace(/\/$/, '') + `/orders/${orderId}/files`;
  const token = typeof localStorage !== 'undefined' ? (localStorage.getItem(APP_CONFIG?.storage?.token || '') || localStorage.getItem('crmToken')) : '';
  const fd = new FormData();
  fd.append('file', file);
  if (orderItemId != null) fd.append('orderItemId', String(orderItemId));
  const res = await fetch(fullUrl, {
    method: 'POST',
    body: fd,
    headers: token ? { Authorization: `Bearer ${token}` } : {}
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`${res.status}: ${text || res.statusText}`);
  }
  const data = await res.json() as OrderFile;
  return { data };
};
export const deleteOrderFile = (orderId: number, fileId: number) => api.delete(`/orders/${orderId}/files/${fileId}`);
export const approveOrderFile = (orderId: number, fileId: number) => api.post<OrderFile>(`/orders/${orderId}/files/${fileId}/approve`, {});
export const retryOrderPhotoFiles = (orderId: number) =>
  api.post<{ ok: true; started: boolean; count: number }>(`/orders/${orderId}/retry-photo-files`, {});

/** Префлайт: проверка макета (PDF, JPG, PNG, TIFF) */
export interface PreflightReport {
  type: 'pdf' | 'jpeg' | 'png' | 'tiff';
  valid: boolean;
  issues: Array<{ severity: 'error' | 'warning' | 'info'; code: string; message: string }>;
  info: Record<string, unknown>;
}
export const getPreflightReport = (orderId: number, fileId: number) =>
  api.get<PreflightReport>(`/orders/${orderId}/files/${fileId}/preflight`);

export const getOrderFileExternalLink = (orderId: number, fileId: number) =>
  api.get<{ url: string }>(`/orders/${orderId}/files/${fileId}/external-link`);

export interface OrderFileAccessLog {
  id: number;
  orderId: number;
  fileId: number;
  userId?: number | null;
  userName?: string | null;
  userEmail?: string | null;
  action: 'download' | 'external_link' | string;
  storage?: string | null;
  ip?: string | null;
  userAgent?: string | null;
  createdAt: string;
}

export const getOrderFileAccessLogs = (orderId: number, fileId: number) =>
  api.get<OrderFileAccessLog[]>(`/orders/${orderId}/files/${fileId}/access-logs`);

/** Скачивание файла по ID через fetch. Имя — из Content-Disposition. */
export type OrderFileDownloadPhase = 'requesting' | 'streaming' | 'saving' | 'done';

export interface DownloadOrderFileOptions {
  onPhaseChange?: (phase: OrderFileDownloadPhase) => void;
  onProgress?: (loadedBytes: number, totalBytes: number | null) => void;
}

export const downloadOrderFile = async (
  orderId: number,
  fileId: number,
  suggestedFileName: string,
  options?: DownloadOrderFileOptions,
) => {
  const base = api.defaults.baseURL || API_BASE_URL || '/api';
  const fullUrl = (base.startsWith('http') ? base : `${typeof window !== 'undefined' ? window.location.origin : ''}${base}`).replace(/\/$/, '') + `/orders/${orderId}/files/${fileId}/download`;
  const token = typeof localStorage !== 'undefined' ? (localStorage.getItem(APP_CONFIG?.storage?.token || '') || localStorage.getItem('crmToken')) : '';
  options?.onPhaseChange?.('requesting');
  const res = await fetch(fullUrl, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(res.status === 404 ? 'Файл не найден' : `${res.status}: ${text || res.statusText}`);
  }
  const contentLengthHeader = res.headers.get('content-length');
  const parsedTotal = Number(contentLengthHeader ?? 0);
  const totalBytes = Number.isFinite(parsedTotal) && parsedTotal > 0 ? parsedTotal : null;
  let blob: Blob;
  options?.onPhaseChange?.('streaming');
  if (res.body) {
    const reader = res.body.getReader();
    const chunks: ArrayBuffer[] = [];
    let loadedBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const normalized = new Uint8Array(value.byteLength);
      normalized.set(value);
      chunks.push(normalized.buffer);
      loadedBytes += value.byteLength;
      options?.onProgress?.(loadedBytes, totalBytes);
    }
    blob = new Blob(chunks, {
      type: res.headers.get('content-type') || 'application/octet-stream',
    });
  } else {
    blob = await res.blob();
    options?.onProgress?.(blob.size, totalBytes ?? (blob.size > 0 ? blob.size : null));
  }
  if (blob.size === 0) {
    throw new Error('Сервер вернул пустой файл (0 байт). Проверьте, что файл есть на диске.');
  }
  options?.onPhaseChange?.('saving');
  options?.onProgress?.(blob.size, totalBytes ?? blob.size);
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = suggestedFileName || 'download';
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  options?.onPhaseChange?.('done');
};

/** Загрузка файла для превью (без скачивания). Возвращает Blob. */
export const fetchOrderFileForPreview = async (orderId: number, fileId: number): Promise<Blob> => {
  const base = api.defaults.baseURL || API_BASE_URL || '/api';
  const fullUrl = (base.startsWith('http') ? base : `${typeof window !== 'undefined' ? window.location.origin : ''}${base}`).replace(/\/$/, '') + `/orders/${orderId}/files/${fileId}/download`;
  const token = typeof localStorage !== 'undefined' ? (localStorage.getItem(APP_CONFIG?.storage?.token || '') || localStorage.getItem('crmToken')) : '';
  const res = await fetch(fullUrl, { headers: token ? { Authorization: `Bearer ${token}` } : {} });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(res.status === 404 ? 'Файл не найден' : `${res.status}: ${text || res.statusText}`);
  }
  const blob = await res.blob();
  if (blob.size === 0) {
    throw new Error('Сервер вернул пустой файл (0 байт).');
  }
  return blob;
};

// Payments / Prepayment
export const createPrepaymentLink = (
  orderId: number,
  amount?: number,
  paymentMethod: 'online' | 'offline' = 'online',
  assignToMe?: boolean
) =>
  api.post<Order>(`/orders/${orderId}/prepay`, { amount, paymentMethod, assignToMe });

export type SendPaymentLinkChannel = 'sms' | 'email' | 'both' | 'none';

export const sendOrderPaymentLink = (
  orderId: number,
  payload: { amount?: number; channel: SendPaymentLinkChannel; recreate?: boolean }
) =>
  api.post<
    Order & {
      paymentUrl: string;
      sentSms: boolean;
      sentEmail: boolean;
      smsError?: string;
      emailError?: string;
    }
  >(`/orders/${orderId}/send-payment-link`, payload, { timeout: 45000 });

export type PostalCarrier = 'belpost' | 'europost';
export type PostalShipment = {
  id: number;
  order_id: number;
  carrier: PostalCarrier;
  payer: 'sender_legal';
  organization_id: number | null;
  recipient_name: string;
  recipient_phone: string | null;
  recipient_address: string;
  pickup_point_id: string | null;
  places: number;
  weight_kg: number | null;
  cod_amount: number | null;
  declared_value: number | null;
  tracking_number: string | null;
  external_id: string | null;
  document_id: string | null;
  blank_status: 'none' | 'processing' | 'ready';
  carrier_message: string | null;
  has_blank: boolean;
  status: 'draft' | 'blank_issued' | 'handed_over';
  notes: string | null;
  blank_number: string;
  carrier_title: string;
};

export type PostalCarrierSettingsView = {
  belpostReady: boolean;
  europostReady: boolean;
  belpostBaseUrl: string;
  belpostTokenHint: string;
  europostApiUrl: string;
  europostApiPort: string;
  europostServiceHint: string;
  europostLogin: string;
  europostPasswordHint: string;
  europostLoginTypeId: string;
  europostGoodsId: string;
  europostWarehouseId: string;
  europostWeightTypeId: string;
  europostDeliveryTypeId: string;
};

export const getPostalShipments = (orderId: number) =>
  api.get<PostalShipment[]>(`/orders/${orderId}/postal-shipments`);

export const createPostalShipment = (
  orderId: number,
  body: {
    carrier: PostalCarrier;
    organization_id?: number | null;
    recipient_name: string;
    recipient_phone?: string;
    recipient_address: string;
    pickup_point_id?: string | null;
    places?: number;
    weight_kg?: number | null;
    cod_amount?: number | null;
    declared_value?: number | null;
    notes?: string;
  },
) => api.post<PostalShipment>(`/orders/${orderId}/postal-shipments`, body);

export const updatePostalShipment = (
  orderId: number,
  shipmentId: number,
  body: { tracking_number?: string; notes?: string },
) => api.patch<PostalShipment>(`/orders/${orderId}/postal-shipments/${shipmentId}`, body);

export const downloadPostalBlankPdf = (orderId: number, shipmentId: number) =>
  api.get(`/orders/${orderId}/postal-shipments/${shipmentId}/blank-pdf`, { responseType: 'blob' });

export type EuropostOffice = {
  id: string;
  name: string;
  address: string;
  city: string;
};

export const getEuropostOffices = () =>
  api.get<{ offices: EuropostOffice[] }>('/postal-carriers/europost/offices', { timeout: 45000 });

export type PostalTrackingFilter = 'all' | PostalCarrier;

export type PostalTrackingEvent = {
  id: number;
  eventAt: string | null;
  code: string;
  title: string;
  place: string;
};

export type PostalTrackingShipment = {
  id: number;
  order_id: number;
  order_number: string;
  customer_name: string;
  carrier: PostalCarrier;
  carrier_title: string;
  recipient_name: string;
  recipient_address: string;
  tracking_number: string | null;
  tracking_checked_at: string | null;
  tracking_error: string | null;
  current_status: string;
  current_place: string;
  current_at: string | null;
  events: PostalTrackingEvent[];
};

export const getPostalTracking = (carrier: PostalTrackingFilter) =>
  api.get<{ shipments: PostalTrackingShipment[] }>('/postal-carriers/tracking', { params: { carrier } });

export const refreshPostalTracking = (body: { carrier: PostalTrackingFilter; shipmentId?: number }) =>
  api.post<{ shipments: PostalTrackingShipment[]; updated: number; message: string }>(
    '/postal-carriers/tracking/refresh',
    body,
    { timeout: 120000 },
  );

export const getPostalCarrierStatus = () =>
  api.get<{
    belpostReady: boolean;
    europostReady: boolean;
    belpostMessage: string;
    europostMessage: string;
  }>('/postal-carriers/status');

export const getPostalCarrierSettings = () =>
  api.get<PostalCarrierSettingsView>('/postal-carriers/settings');

export const savePostalCarrierSettings = (body: Record<string, string>) =>
  api.put<PostalCarrierSettingsView>('/postal-carriers/settings', body);

export const checkPostalCarrierAccess = () =>
  api.post<{
    belpost: { ok: boolean; message: string };
    europost: { ok: boolean; message: string };
  }>('/postal-carriers/check', {}, { timeout: 45000 });

// Генерация PDF бланка заказа
export const generateOrderBlankPdf = (orderId: number, companyPhones?: string[]) => {
  const params = companyPhones && companyPhones.length > 0 
    ? { phones: companyPhones } 
    : {};
  return api.get(`/orders/${orderId}/blank-pdf`, { 
    params,
    responseType: 'blob' // Важно для получения бинарных данных
  });
};

// Генерация PDF товарного чека (по заказу, формат как в образце)
export const generateCommodityReceiptPdf = (orderId: number) =>
  api.get(`/orders/${orderId}/commodity-receipt-pdf`, { responseType: 'blob' });

// Генерация PDF бланка товарного чека (пустая форма)
export const generateCommodityReceiptBlankPdf = () =>
  api.get('/orders/commodity-receipt-blank-pdf', { responseType: 'blob' });

// Pricing API
// Back-compat wrapper: route to unified pricing service
export const calculateProductPrice = (params: any) => unifiedCalculatePrice({
  product_id: params?.productId || params?.product_id || 0,
  quantity: params?.quantity || params?.qty || 1,
  channel: params?.pricingType || params?.channel || 'online',
  params: params?.specifications || params || {}
});

// Printers
export const getPrinters = (params?: {
  technology_code?: string;
  department_id?: number;
  executor_user_id?: number;
}) => api.get<Printer[]>('/printers', { params });
const PRINT_TECHNOLOGIES_CACHE_TTL_MS = 60_000;
let printTechnologiesCache: { data: Awaited<ReturnType<typeof api.get<any>>>; ts: number } | null = null;
let printTechnologiesInFlight: ReturnType<typeof api.get<any>> | null = null;

export function invalidatePrintTechnologiesCache(): void {
  printTechnologiesCache = null;
  printTechnologiesInFlight = null;
}

export const getPrintTechnologies = (force = false) => {
  const now = Date.now();
  if (!force && printTechnologiesCache && now - printTechnologiesCache.ts < PRINT_TECHNOLOGIES_CACHE_TTL_MS) {
    return Promise.resolve(printTechnologiesCache.data);
  }
  if (!force && printTechnologiesInFlight) {
    return printTechnologiesInFlight;
  }
  const req = api
    .get('/printing-technologies')
    .then((res) => {
      printTechnologiesCache = { data: res, ts: Date.now() };
      return res;
    })
    .finally(() => {
      if (printTechnologiesInFlight === req) {
        printTechnologiesInFlight = null;
      }
    });
  printTechnologiesInFlight = req;
  return req;
};
export const submitPrinterCounter = (printerId: number, data: { counter_date: string; value: number }) => api.post(`/printers/${printerId}/counters`, data);
export const getPrinterCountersByDate = (date: string, params?: { department_id?: number }) =>
  api.get(`/printers/counters`, { params: { date, ...params } });
export const getPrinterCountersByMonth = (month: string, params?: { department_id?: number }) =>
  api.get(`/printers/counters`, { params: { month, ...params }, timeout: 120000 });
export const getDailyCashByMonth = (month: string, params?: { department_id?: number }) =>
  api.get(`/reports/daily-cash-by-month`, { params: { month, ...params }, timeout: 120000 });
export const getDailySummary = (date: string) => api.get(`/reports/daily/${date}/summary`);

export type CashRegisterDayPayload = {
  date: string;
  cash_in_today: number;
  issued_today: number;
  issued_by_operators: Array<{ user_id: number; user_name: string; amount: number }>;
  contributions_by_user: Array<{ user_id: number; user_name?: string; amount: number }>;
  order_volume_work_day: number;
  orders_included_count: number;
  orders_zero_cash: Array<{
    id: number;
    number?: string;
    cash_for_report_date: number;
    prepaymentAmount?: number | null;
    prepaymentUpdatedAt?: string | null;
    prepaymentStatus?: string | null;
    payment_channel?: string | null;
  }>;
  backfill_updated?: number;
};

export const getCashRegisterDay = (date: string, params?: { department_id?: number }) =>
  api.get<CashRegisterDayPayload>(`/reports/daily/${date}/cash-register`, { params });

export const recalculateCashRegisterDay = (date: string, params?: { department_id?: number }) =>
  api.post<CashRegisterDayPayload>(`/reports/daily/${date}/cash-register/recalculate`, {}, { params });

export const getDepartmentCashActual = (date: string, params?: { department_id?: number }) =>
  api.get<{ date: string; department_id: number | null; cash_actual: number | null }>(
    `/reports/daily/${date}/cash-actual`,
    { params },
  );

export const saveDepartmentCashActual = (
  date: string,
  cash_actual: number,
  params?: { department_id?: number },
) =>
  api.put<{ date: string; department_id: number; cash_actual: number }>(
    `/reports/daily/${date}/cash-actual`,
    { cash_actual },
    { params },
  );

// Calculators (MVP)
export const getFlyersSchema = () => api.get('/calculators/flyers-color');
export const calcFlyersPrice = (payload: { format: 'A6'|'A5'|'A4'; qty: number; sides: 1|2; paperDensity?: 130|150; lamination?: 'none'|'matte'|'glossy' }) =>
  api.post('/calculators/flyers-color/price', payload);

// Enhanced Calculator with Pricing Policy (migrated to pricing module)
export const getEnhancedProductTypes = () => api.get('/pricing/product-types');
export const getEnhancedProductSchema = (key: string) => api.get(`/pricing/product-types/${key}/schema`);
export const getProductSchemaById = (productId: number, options?: { compact?: boolean }) =>
  api.get(`/products/${productId}/schema`, {
    params: options?.compact ? { compact: 1 } : undefined,
  });
export const upsertEnhancedProduct = (product: any) => api.post('/pricing/product-types', product);
export const upsertEnhancedProductSchema = (key: string, schema: any) => api.put(`/pricing/product-types/${key}/schema`, schema);
export const deleteEnhancedProduct = (key: string) => api.delete(`/pricing/product-types/${key}`);
export const calcEnhancedFlyersPrice = (payload: { 
  format: 'A6'|'A5'|'A4'; 
  qty: number; 
  sides: 1|2; 
  paperDensity?: 130|150; 
  lamination?: 'none'|'matte'|'glossy';
  priceType?: 'rush'|'online'|'promo';
  customerType?: 'regular'|'vip';
}) => unifiedCalculatePrice({
  product_id: 0,
  quantity: payload.qty,
  channel: (payload.priceType as any) || 'online',
  params: { productType: 'flyers', ...payload }
});

export const calcEnhancedBusinessCardsPrice = (payload: {
  qty: number;
  lamination?: 'none'|'matte'|'glossy';
  magnetic?: boolean;
  priceType?: 'rush'|'online'|'promo';
  customerType?: 'regular'|'vip';
}) => unifiedCalculatePrice({
  product_id: 0,
  quantity: payload.qty,
  channel: (payload.priceType as any) || 'online',
  params: { productType: 'business_cards', ...payload }
});

export const calcEnhancedBookletsPrice = (payload: {
  format: 'A4'|'A5';
  pages: number;
  qty: number;
  priceType?: 'rush'|'online'|'promo';
  customerType?: 'regular'|'vip';
}) => unifiedCalculatePrice({
  product_id: 0,
  quantity: payload.qty,
  channel: (payload.priceType as any) || 'online',
  params: { productType: 'booklets', ...payload }
});

export const calcUniversalPrice = (payload: {
  productType: string;
  specifications: any;
  qty: number;
  priceType?: 'rush'|'online'|'promo';
  customerType?: 'regular'|'vip';
}) => unifiedCalculatePrice({
  product_id: 0,
  quantity: payload.qty,
  channel: (payload.priceType as any) || 'online',
  params: { productType: payload.productType, ...payload.specifications }
});

// Категории материалов
export const getMaterialCategories = () => api.get<any[]>('/material-categories');
export const getMaterialCategoryStats = () => api.get<any[]>('/material-categories/stats');
export const createMaterialCategory = (category: any) => api.post<any>('/material-categories', category);
export const updateMaterialCategory = (id: number, category: any) => api.put<any>(`/material-categories/${id}`, category);
export const deleteMaterialCategory = (id: number) => api.delete(`/material-categories/${id}`);

// Типы материалов (иерархия внутри категорий)
export interface MaterialTypeDto {
  id: number;
  category_id: number;
  category_name?: string;
  name: string;
  code?: string | null;
  description?: string | null;
  is_active?: number | boolean;
  materials_count?: number;
  print_technologies_count?: number;
}

export interface MaterialPrintTechnologyDto {
  id?: number;
  material_type_id?: number;
  technology_code: string;
  technology_name?: string;
  pricing_mode?: string;
  supports_indoor: number | boolean;
  supports_outdoor: number | boolean;
  is_default: number | boolean;
  priority: number;
  is_active?: number | boolean;
}

export const getMaterialTypes = (params?: { category_id?: number; search?: string; only_active?: boolean }) =>
  api.get<MaterialTypeDto[]>('/material-types', { params });
export const getMaterialTypeById = (id: number) => api.get<MaterialTypeDto>(`/material-types/${id}`);
export const createMaterialType = (payload: Partial<MaterialTypeDto>) => api.post<MaterialTypeDto>('/material-types', payload);
export const updateMaterialType = (id: number, payload: Partial<MaterialTypeDto>) =>
  api.put<MaterialTypeDto>(`/material-types/${id}`, payload);
export const deleteMaterialType = (id: number) => api.delete(`/material-types/${id}`);
export const getMaterialTypePrintTechnologies = (id: number) =>
  api.get<MaterialPrintTechnologyDto[]>(`/material-types/${id}/print-technologies`);
export const replaceMaterialTypePrintTechnologies = (
  id: number,
  printTechnologies: MaterialPrintTechnologyDto[],
) =>
  api.put<MaterialPrintTechnologyDto[]>(
    `/material-types/${id}/print-technologies`,
    { print_technologies: printTechnologies },
  );

// Поставщики
export const getSuppliers = () => api.get<any[]>('/suppliers');
export const getActiveSuppliers = () => api.get<any[]>('/suppliers/active');
export const createSupplier = (supplier: any) => api.post<any>('/suppliers', supplier);

// Отчеты склада
export const getWarehouseSummary = (filters?: any) => api.get<any>('/warehouse-reports/summary', { params: filters });
export const getLowStockItems = (filters?: any) => api.get<any[]>('/warehouse-reports/low-stock', { params: filters });
export const getSupplierSummary = (filters?: any) => api.get<any[]>('/warehouse-reports/suppliers', { params: filters });
export const getMaterialMovements = (filters?: any) => api.get<any[]>('/warehouse-reports/movements', { params: filters });
export const getCategorySummary = (filters?: any) => api.get<any[]>('/warehouse-reports/categories', { params: filters });
export const generatePdfReport = (reportType: string) => {
  console.log('API: Generating PDF report for type:', reportType);
  return api.get(`/warehouse-reports/pdf/${reportType}`, { responseType: 'blob' });
};

// Расширенная аналитика склада
export const getABCAnalysis = (filters?: any) => api.get<any[]>('/warehouse-reports/abc-analysis', { params: filters });
export const getTurnoverAnalysis = (filters?: any) => api.get<any[]>('/warehouse-reports/turnover-analysis', { params: filters });
export const getCostAnalysis = (filters?: any) => api.get<any[]>('/warehouse-reports/cost-analysis', { params: filters });
export const getSupplierAnalytics = (filters?: any) => api.get<any[]>('/warehouse-reports/supplier-analytics', { params: filters });
export const getForecastingData = (filters?: any) => api.get<any[]>('/warehouse-reports/forecasting', { params: filters });
export const updateSupplier = (id: number, supplier: any) => api.put<any>(`/suppliers/${id}`, supplier);
export const deleteSupplier = (id: number) => api.delete(`/suppliers/${id}`);
export const getSupplierStats = () => api.get<any[]>('/suppliers/stats');
export const getSupplierMaterials = (id: number) => api.get<any[]>(`/suppliers/${id}/materials`);

// Автозаказ
export const getAutoOrderRules = () => api.get<any[]>('/auto-order/rules');
export const createAutoOrderRule = (rule: any) => api.post<any>('/auto-order/rules', rule);
export const updateAutoOrderRule = (id: number, rule: any) => api.put<any>(`/auto-order/rules/${id}`, rule);
export const deleteAutoOrderRule = (id: number) => api.delete(`/auto-order/rules/${id}`);
export const checkMaterialsForAutoOrder = () => api.post<any[]>('/auto-order/check', {});
export const getAutoOrderRequests = () => api.get<any[]>('/auto-order/requests');
export const createAutoOrderRequest = (request: any) => api.post<any>('/auto-order/requests', request);
export const updateAutoOrderRequestStatus = (id: number, status: 'pending'|'sent'|'confirmed'|'delivered'|'cancelled') =>
  api.put(`/auto-order/requests/${id}/status`, { status });
export const getAutoOrderTemplates = () => api.get<any[]>('/auto-order/templates');
export const createAutoOrderTemplate = (template: any) => api.post<any>('/auto-order/templates', template);
export const generateAutoOrderMessage = (payload: { requestId: number; templateId?: number }) =>
  api.post<{ message: string }>('/auto-order/generate-message', payload);

// Уведомления
export const getMaterialAlerts = (params?: any) => api.get<any[]>('/material-alerts', { params });
export const getUnreadMaterialAlerts = () => api.get<any[]>('/material-alerts/unread');
export const markAlertAsRead = (id: number) => api.put(`/material-alerts/${id}/read`);
export const markAllAlertsAsRead = () => api.put('/material-alerts/read-all');
export const deleteAlert = (id: number) => api.delete(`/material-alerts/${id}`);
export const checkMaterialAlerts = () => api.post<any>('/material-alerts/check');
export const getAlertStats = () => api.get<any>('/material-alerts/stats');

// Массовые операции
export const bulkUpdateMaterials = (updates: any[]) => api.post<any>('/material-bulk/update', { updates });
export const bulkSpendMaterials = (spends: any[]) => api.post<any>('/material-bulk/spend', { spends });
export const bulkCreateMaterials = (materials: any[]) => api.post<any>('/material-bulk/create', { materials });
export const bulkDeleteMaterials = (materialIds: number[]) => api.post<any>('/material-bulk/delete', { materialIds });
export const bulkChangeCategory = (materialIds: number[], categoryId: number) => 
  api.post<any>('/material-bulk/change-category', { materialIds, categoryId });
export const bulkChangeSupplier = (materialIds: number[], supplierId: number) => 
  api.post<any>('/material-bulk/change-supplier', { materialIds, supplierId });

// Импорт/экспорт
export const exportMaterialsCSV = (params?: any) => api.get('/material-import-export/export/csv', { params, responseType: 'blob' });
export const exportMaterialsJSON = (params?: any) => api.get('/material-import-export/export/json', { params });
export const importMaterialsJSON = (data: any) => api.post<any>('/material-import-export/import', data);
export const getImportTemplate = () => api.get<any>('/material-import-export/template');
export const validateImportData = (data: any) => api.post<any>('/material-import-export/validate', data);

// Отчеты по материалам
export const getMaterialReports = {
  inventory: (params?: any) => api.get<any[]>('/material-reports/inventory', { params }),
  consumption: (params?: any) => api.get<any[]>('/material-reports/consumption', { params }),
  cost: (params?: any) => api.get<any[]>('/material-reports/cost', { params }),
  summary: () => api.get<any>('/material-reports/summary'),
  dailyMovement: (params?: any) => api.get<any[]>('/material-reports/daily-movement', { params })
};

// Отслеживание стоимости
export const getMaterialCostTracking = {
  history: (params?: any) => api.get<any[]>('/material-cost-tracking/history', { params }),
  materialHistory: (materialId: number, params?: any) => api.get<any[]>(`/material-cost-tracking/history/${materialId}`, { params }),
  stats: (params?: any) => api.get<any>('/material-cost-tracking/stats', { params }),
  priceChanges: (params?: any) => api.get<any[]>('/material-cost-tracking/price-changes', { params }),
  trends: (params?: any) => api.get<any[]>('/material-cost-tracking/trends', { params }),
  updatePrice: (materialId: number, newPrice: number, reason: string) => 
    api.put<any>(`/material-cost-tracking/price/${materialId}`, { new_price: newPrice, reason })
};


// Database Pricing API
export const getDatabaseBasePrices = () => api.get('/database-pricing/base-prices');
export const getDatabaseUrgencyMultipliers = () => api.get('/database-pricing/urgency-multipliers');
export const getDatabaseVolumeDiscounts = () => api.get('/database-pricing/volume-discounts');
export const getDatabaseLoyaltyDiscounts = () => api.get('/database-pricing/loyalty-discounts');
export const updateDatabaseBasePrice = (productType: string, productVariant: string, prices: any) => 
  api.put(`/database-pricing/base-prices/${productType}/${productVariant}`, prices);
export const updateDatabaseUrgencyMultiplier = (priceType: string, multiplier: number) => 
  api.put(`/database-pricing/urgency-multipliers/${priceType}`, { multiplier });
export const updateDatabaseVolumeDiscount = (id: number, minQuantity: number, discountPercent: number) => 
  api.put(`/database-pricing/volume-discounts/${id}`, { min_quantity: minQuantity, discount_percent: discountPercent });
export const updateDatabaseLoyaltyDiscount = (customerType: string, discountPercent: number) => 
  api.put(`/database-pricing/loyalty-discounts/${customerType}`, { discount_percent: discountPercent });
export const calculateDatabasePrice = (params: any) => 
  api.post('/database-pricing/calculate', params);

// Order Management API
export const getPageChanges = (pageId: number, lastUpdate: string) => 
  api.get(`/order-management/pages/${pageId}/changes?lastUpdate=${lastUpdate}`);

// Customers API
export const getCustomers = (params?: {
  type?: 'individual' | 'legal';
  search?: string;
  /** 0 — без даты и суммы последнего заказа */
  stats?: 0 | 1;
}) =>
  api.get<Customer[]>('/customers', { params });

export const getCustomersPage = (params: {
  type?: 'individual' | 'legal';
  search?: string;
  limit: number;
  offset: number;
  stats?: 0 | 1;
}) =>
  api.get<{ customers: Customer[]; total: number }>('/customers', {
    params: { ...params, paged: 1 },
  });
export const getCustomer = (id: number) => 
  api.get<Customer>(`/customers/${id}`);
export const getCustomerProjects = (customerId: number) =>
  api.get(`/customers/${customerId}/projects`);
export const getCustomerOrders = (customerId: number) =>
  api.get<Order[]>(`/customers/${customerId}/orders`);
export const downloadCustomerReconciliation = (customerId: number, params?: { from?: string; to?: string }) =>
  api.get(`/customers/${customerId}/reconciliation`, {
    params: {
      from: params?.from || undefined,
      to: params?.to || undefined,
    },
    responseType: 'blob',
  });
export const generateOrderItemProduction = (orderId: number, orderItemId: number) =>
  api.post(`/orders/${orderId}/items/${orderItemId}/generate-production`);
export const getOrderItemProductionStatus = (orderId: number, orderItemId: number) =>
  api.get(`/orders/${orderId}/items/${orderItemId}/production-status`);
export const createCustomer = (customer: Omit<Customer, 'id' | 'created_at' | 'updated_at'>) => 
  api.post<Customer>('/customers', customer);
export const updateCustomer = (id: number, customer: Partial<Omit<Customer, 'id' | 'created_at' | 'updated_at'>>) => 
  api.put<Customer>(`/customers/${id}`, customer);
export const deleteCustomer = (id: number) => 
  api.delete(`/customers/${id}`);

export const getCustomerLegalDocuments = (customerId: number) =>
  api.get<CustomerLegalDocument[]>(`/customers/${customerId}/legal-documents`);
export const createCustomerLegalDocument = (
  customerId: number,
  body: {
    title: string;
    document_kind?: string | null;
    issued_at: string;
    returned_at?: string | null;
    notes?: string | null;
    order_id?: number | null;
  },
) => api.post<CustomerLegalDocument>(`/customers/${customerId}/legal-documents`, body);
export const updateCustomerLegalDocument = (
  customerId: number,
  documentId: number,
  body: Partial<{
    title: string;
    document_kind: string | null;
    issued_at: string;
    returned_at: string | null;
    notes: string | null;
    order_id: number | null;
  }>,
) => api.put<CustomerLegalDocument>(`/customers/${customerId}/legal-documents/${documentId}`, body);
export const deleteCustomerLegalDocument = (customerId: number, documentId: number) =>
  api.delete(`/customers/${customerId}/legal-documents/${documentId}`);
export const downloadCustomerLegalDocumentFile = (customerId: number, documentId: number) =>
  api.get(`/customers/${customerId}/legal-documents/${documentId}/file`, { responseType: 'blob' });

export const getCustomerLegalLedger = (customerId: number, orderId?: number) =>
  api.get<CustomerLegalLedger>(`/customers/${customerId}/legal-ledger`, {
    params: orderId ? { orderId } : undefined,
  });

export const createCustomerLegalPayment = (customerId: number, form: FormData) =>
  api.post<CustomerLegalLedger>(`/customers/${customerId}/legal-payments`, form);

export const deleteCustomerLegalPayment = (customerId: number, paymentId: number) =>
  api.delete<CustomerLegalLedger>(`/customers/${customerId}/legal-payments/${paymentId}`);

export const downloadCustomerLegalPaymentFile = (customerId: number, paymentId: number, fileId: number) =>
  api.get(`/customers/${customerId}/legal-payments/${paymentId}/files/${fileId}`, { responseType: 'blob' });

// Document Templates API
export const getDocumentTemplates = () => 
  api.get<DocumentTemplate[]>('/document-templates');
export const getDocumentTemplatesByType = (type: 'contract' | 'act' | 'invoice' | 'tn') => 
  api.get<DocumentTemplate[]>(`/document-templates/type/${type}`);
export const getDocumentTemplate = (id: number) => 
  api.get<DocumentTemplate>(`/document-templates/${id}`);
export const uploadDocumentTemplate = (formData: FormData) => 
  api.post<DocumentTemplate>('/document-templates', formData);
export const setDefaultTemplate = (id: number) => 
  api.patch<DocumentTemplate>(`/document-templates/${id}/set-default`);
export const deleteDocumentTemplate = (id: number) => 
  api.delete(`/document-templates/${id}`);
export const downloadDocumentTemplate = (id: number) => 
  api.get(`/document-templates/${id}/download`, { responseType: 'blob' });
export const generateDocumentFromTemplate = (id: number, data: TemplateData) => 
  api.post(`/document-templates/${id}/generate`, data, { responseType: 'blob' });
export const generateDocumentByType = (type: 'contract' | 'act' | 'invoice' | 'tn', data: TemplateData) => 
  api.post(`/document-templates/generate/${type}`, data, { responseType: 'blob' });

/** Генерация акта, счёта, договора или накладной по заказам: номер и файл сохраняются на бэкенде. */
export const generateDocumentByTypeFromOrders = (type: 'act' | 'invoice' | 'contract' | 'tn', orderIds: number[]) =>
  api.post(`/document-templates/generate/${type}/from-orders`, { orderIds }, { responseType: 'blob' });

// Анализ шаблона и маппинг полей
export interface TemplateAnalysis {
  placeholders: string[];
  type: 'docx' | 'xlsx' | 'xls';
}

export interface FieldMapping {
  id?: number;
  templateField: string;
  systemField: string;
  fieldLabel?: string;
}

export const analyzeTemplate = (id: number) => 
  api.get<TemplateAnalysis>(`/document-templates/${id}/analyze`);
export const getTemplateFieldMapping = (id: number) => 
  api.get<FieldMapping[]>(`/document-templates/${id}/mapping`);
export const saveTemplateFieldMapping = (id: number, mappings: FieldMapping[]) => 
  api.post<FieldMapping[]>(`/document-templates/${id}/mapping`, { mappings });

// Organizations API (реквизиты для товарного чека)
export interface Organization {
  id: number;
  name: string;
  unp?: string;
  legal_address?: string;
  phone?: string;
  email?: string;
  bank_details?: string;
  logo_url?: string;
  work_schedule?: string;
  /** Пусто или 0 — без НДС. Цена для клиента включает НДС, если ставка задана. */
  vat_rate?: number | null;
  is_default?: number;
  sort_order?: number;
  created_at?: string;
  updated_at?: string;
}

export const getOrganizations = () => api.get<Organization[]>('/organizations');
export const getDefaultOrganization = () => api.get<Organization | null>('/organizations/default');
export const getOrganization = (id: number) => api.get<Organization>(`/organizations/${id}`);
export const createOrganization = (data: Partial<Organization>) => api.post<Organization>('/organizations', data);
export const updateOrganization = (id: number, data: Partial<Organization>) => api.put<Organization>(`/organizations/${id}`, data);
export const deleteOrganization = (id: number) => api.delete(`/organizations/${id}`);
export const getReceiptTemplate = (organizationId: number) =>
  api.get<{ organization_id: number; html_content: string }>(`/organizations/${organizationId}/receipt-template`);
export const saveReceiptTemplate = (organizationId: number, html_content: string) =>
  api.put<{ organization_id: number; html_content: string }>(`/organizations/${organizationId}/receipt-template`, { html_content });
export const getOrderBlankTemplate = (organizationId: number) =>
  api.get<{ organization_id: number; html_content: string }>(`/organizations/${organizationId}/order-blank-template`);
export const saveOrderBlankTemplate = (organizationId: number, html_content: string) =>
  api.put<{ organization_id: number; html_content: string }>(`/organizations/${organizationId}/order-blank-template`, { html_content });

// Design Templates API (каталог шаблонов для редактора макетов)
export interface DesignTemplate {
  id: number;
  /** 6-значный код семьи (000001); на сайте показывается вместо name */
  design_code?: string;
  name: string;
  description?: string | null;
  category_id?: number | null;
  /** Имя категории (денормализация; в public API — для отображения) */
  category?: string | null;
  preview_url?: string | null;
  /** Управляемое превью для сайта; если пусто, сайт использует preview_url/fallback. */
  site_preview_url?: string | null;
  spec?: string | null;
  is_active: number;
  sort_order: number;
  author_user_id?: number | null;
  /** Кто загрузил макет. Право правки сотрудника считается по этому полю, не по автору ЗП. */
  uploaded_by_user_id?: number | null;
  uploaded_by_name?: string | null;
  usage_fee?: number;
  author_percent?: number;
  author_name?: string | null;
  delete_request_id?: number | null;
  delete_requested_by_user_id?: number | null;
  delete_requested_by_name?: string | null;
  delete_requested_at?: string | null;
  subtype_link_count?: number;
  /** Доступные size_id для семьи design_code в рамках подтипа */
  available_size_ids?: string[];
  /** Карта sizeId -> designTemplateId варианта семьи */
  variant_by_size?: Record<string, number>;
  created_at?: string;
  updated_at?: string;
}

export interface DesignTemplateSpec {
  width_mm?: number;
  height_mm?: number;
  page_count?: number;
  /** flat (полиграфия) | souvenir_3d. Default flat для старых шаблонов. */
  editorKind?: 'flat' | 'souvenir_3d';
  [key: string]: unknown;
}

/** Полезная нагрузка для create/update — spec как объект, is_active как boolean */
export type DesignTemplateInput = Omit<Partial<DesignTemplate>, 'spec' | 'is_active' | 'author_name'> & {
  name?: string;
  spec?: object | string | null;
  is_active?: boolean | number;
  author_user_id?: number | null;
  usage_fee?: number;
  author_percent?: number;
};

export interface DesignTemplateImportResult {
  template: DesignTemplate;
  templates?: DesignTemplate[];
  design_code?: string;
  warnings: string[];
  errors: string[];
}

export interface DesignTemplateCategory {
  id: number;
  name: string;
  sort_order: number;
  created_at?: string;
  template_count?: number;
}

/** Категория в public API (без служебных полей CRM). */
export interface PublicDesignTemplateCategory {
  id: number;
  name: string;
  sort_order: number;
}

/** Прокси: скачать изображение по HTTPS (Я.Диск, Google Drive, прямая ссылка) — обход CORS в браузере */
export const fetchImageFromUrl = (url: string) =>
  api.post<Blob>('/images/from-url', { url }, { responseType: 'blob' });

export const getDesignTemplateCategories = () =>
  api.get<DesignTemplateCategory[]>('/design-templates/categories');
export const createDesignTemplateCategory = (name: string) =>
  api.post<DesignTemplateCategory>('/design-templates/categories', { name });
export const updateDesignTemplateCategory = (
  id: number,
  data: { name?: string; sort_order?: number },
) => api.put<DesignTemplateCategory>(`/design-templates/categories/${id}`, data);
export const deleteDesignTemplateCategory = (id: number) =>
  api.delete(`/design-templates/categories/${id}`);

export interface DesignFont {
  id: number;
  family_name: string;
  label: string;
  filename: string;
  format: string;
  weight: string;
  style: string;
  sort_order: number;
  is_active: boolean;
  name_aliases?: string[];
  url: string;
  created_at?: string;
  updated_at?: string;
}

export const getDesignFonts = () => api.get<DesignFont[]>('/design-fonts');

export const getPublicDesignFonts = () => api.get<DesignFont[]>('/design-fonts/public/list');

export const createDesignFont = (payload: {
  family_name?: string;
  label?: string;
  file: File;
  weight?: string;
  style?: string;
}) => {
  const formData = new FormData();
  if (payload.family_name?.trim()) formData.append('family_name', payload.family_name.trim());
  if (payload.label) formData.append('label', payload.label);
  if (payload.weight) formData.append('weight', payload.weight);
  if (payload.style) formData.append('style', payload.style);
  formData.append('file', payload.file);
  return api.post<DesignFont>('/design-fonts', formData);
};

export type DesignFontBatchItemResult =
  | { status: 'created'; filename: string; family_name: string; font: DesignFont }
  | { status: 'updated'; filename: string; family_name: string; font: DesignFont }
  | { status: 'skipped'; filename: string; family_name: string; reason: string }
  | { status: 'error'; filename: string; family_name?: string; error: string };

export interface DesignFontBatchResult {
  results: DesignFontBatchItemResult[];
  created: number;
  updated: number;
  skipped: number;
  failed: number;
}

export const createDesignFontsBatch = (files: File[]) => {
  const formData = new FormData();
  for (const file of files) {
    formData.append('files', file);
  }
  return api.post<DesignFontBatchResult>('/design-fonts/batch', formData);
};

export const updateDesignFont = (
  id: number,
  payload: { family_name?: string; label?: string; file?: File; is_active?: boolean },
) => {
  const formData = new FormData();
  if (payload.family_name) formData.append('family_name', payload.family_name);
  if (payload.label) formData.append('label', payload.label);
  if (payload.is_active === false) formData.append('is_active', 'false');
  if (payload.is_active === true) formData.append('is_active', 'true');
  if (payload.file) formData.append('file', payload.file);
  return api.put<DesignFont>(`/design-fonts/${id}`, formData);
};

export const deactivateDesignFont = (id: number) => api.delete(`/design-fonts/${id}`);

export type DesignAssetKind = 'clipart' | 'background';

export interface DesignAsset {
  id: number;
  label: string;
  kind: DesignAssetKind;
  filename: string;
  mime: string | null;
  format: 'svg' | 'png' | 'webp';
  width: number | null;
  height: number | null;
  thumb_filename: string | null;
  category: string | null;
  sort_order: number;
  is_active: boolean;
  url: string;
  thumbUrl: string;
  created_at?: string;
  updated_at?: string;
}

export const getDesignAssets = (kind?: DesignAssetKind) =>
  api.get<DesignAsset[]>('/design-assets', { params: kind ? { kind } : undefined });

export const getPublicDesignAssets = (kind?: DesignAssetKind) =>
  api.get<DesignAsset[]>('/design-assets/public/list', { params: kind ? { kind } : undefined });

export const createDesignAsset = (payload: {
  file: File;
  label?: string;
  kind?: DesignAssetKind;
  category?: string;
}) => {
  const formData = new FormData();
  formData.append('file', payload.file);
  if (payload.label) formData.append('label', payload.label);
  if (payload.kind) formData.append('kind', payload.kind);
  if (payload.category) formData.append('category', payload.category);
  return api.post<DesignAsset>('/design-assets', formData);
};

export type DesignAssetBatchItemResult =
  | { status: 'created'; filename: string; asset: DesignAsset }
  | { status: 'error'; filename: string; error: string };

export interface DesignAssetBatchResult {
  results: DesignAssetBatchItemResult[];
  created: number;
  failed: number;
}

export const createDesignAssetsBatch = (
  files: File[],
  payload?: { kind?: DesignAssetKind; category?: string },
) => {
  const formData = new FormData();
  for (const file of files) formData.append('files', file);
  if (payload?.kind) formData.append('kind', payload.kind);
  if (payload?.category) formData.append('category', payload.category);
  return api.post<DesignAssetBatchResult>('/design-assets/batch', formData);
};

export const updateDesignAsset = (
  id: number,
  payload: {
    label?: string;
    kind?: DesignAssetKind;
    category?: string;
    file?: File;
    is_active?: boolean;
  },
) => {
  const formData = new FormData();
  if (payload.label != null) formData.append('label', payload.label);
  if (payload.kind) formData.append('kind', payload.kind);
  if (payload.category != null) formData.append('category', payload.category);
  if (payload.is_active === false) formData.append('is_active', 'false');
  if (payload.is_active === true) formData.append('is_active', 'true');
  if (payload.file) formData.append('file', payload.file);
  return api.put<DesignAsset>(`/design-assets/${id}`, formData);
};

export const deactivateDesignAsset = (id: number) => api.delete(`/design-assets/${id}`);

export const getDesignTemplates = () => api.get<DesignTemplate[]>('/design-templates');
export const getDesignTemplatesByCategory = (category: string) =>
  api.get<DesignTemplate[]>(`/design-templates/category/${encodeURIComponent(category)}`);
export const getDesignTemplate = (id: number) => api.get<DesignTemplate>(`/design-templates/${id}`);
export const createDesignTemplate = (data: DesignTemplateInput) =>
  api.post<DesignTemplate>('/design-templates', data);
export const updateDesignTemplate = (id: number, data: DesignTemplateInput) =>
  api.put<DesignTemplate>(`/design-templates/${id}`, data);
export const deleteDesignTemplate = (id: number) => api.delete(`/design-templates/${id}`);

export interface DesignTemplateDeleteRequest {
  id: number;
  design_template_id: number;
  design_code: string | null;
  template_name: string | null;
  requested_by_user_id: number;
  requested_by_name: string | null;
  requested_at: string;
  status: 'pending' | 'rejected' | 'confirmed';
  resolved_by_user_id?: number | null;
  resolved_at?: string | null;
}

export const requestDesignTemplateDeletion = (id: number) =>
  api.post<DesignTemplateDeleteRequest>(`/design-templates/${id}/delete-request`);
export const getDesignTemplateDeleteRequests = (status: 'pending' | 'rejected' = 'pending') =>
  api.get<{ requests: DesignTemplateDeleteRequest[] }>('/design-templates/delete-requests', { params: { status } });
export const confirmDesignTemplateDeletion = (requestId: number) =>
  api.post<{ ok: true }>(`/design-templates/delete-requests/${requestId}/confirm`);
export const rejectDesignTemplateDeletion = (requestId: number) =>
  api.post<DesignTemplateDeleteRequest>(`/design-templates/delete-requests/${requestId}/reject`);
export const uploadDesignTemplatePreview = (file: File) => {
  const formData = new FormData();
  formData.append('preview', file);
  return api.post<{ filename: string; url: string }>('/design-templates/upload-preview', formData);
};

export interface DesignTemplateAsset {
  id: number;
  templateId: number;
  filename: string;
  originalName: string | null;
  mime?: string | null;
  size: number;
  width?: number | null;
  height?: number | null;
  url: string;
  thumbUrl?: string | null;
}

export const uploadDesignTemplateAsset = (
  templateId: number,
  file: File,
  onUploadProgress?: (event: AxiosProgressEvent) => void,
) => {
  const formData = new FormData();
  formData.append('file', file);
  return api.post<DesignTemplateAsset>(`/design-templates/${templateId}/assets`, formData, { onUploadProgress });
};
export const importDesignTemplateFile = (payload: {
  file?: File | null;
  sourceFile?: File | null;
  name?: string;
  design_code?: string;
  description?: string;
  category_id?: number | null;
  category?: string;
  productId?: number | string;
  typeId?: number | string;
  sizeId?: string;
  sortOrder?: number;
  author_user_id?: number;
  usage_fee?: number;
  author_percent?: number;
}) => {
  const formData = new FormData();
  if (payload.file) formData.append('file', payload.file);
  if (payload.sourceFile) formData.append('sourceFile', payload.sourceFile);
  if (payload.name) formData.append('name', payload.name);
  if (payload.design_code) formData.append('design_code', payload.design_code);
  if (payload.description) formData.append('description', payload.description);
  if (payload.category_id != null) formData.append('category_id', String(payload.category_id));
  else if (payload.category) formData.append('category', payload.category);
  if (payload.productId != null && payload.productId !== '') formData.append('productId', String(payload.productId));
  if (payload.typeId != null && payload.typeId !== '') formData.append('typeId', String(payload.typeId));
  if (payload.sizeId) formData.append('sizeId', payload.sizeId);
  if (payload.sortOrder != null) formData.append('sortOrder', String(payload.sortOrder));
  if (payload.author_user_id != null) formData.append('author_user_id', String(payload.author_user_id));
  if (payload.usage_fee != null) formData.append('usage_fee', String(payload.usage_fee));
  if (payload.author_percent != null) formData.append('author_percent', String(payload.author_percent));
  return api.post<DesignTemplateImportResult>('/design-templates/import', formData);
};

/** Заменить designState существующего шаблона из SVG/ZIP (id и привязки к продукту сохраняются). */
export const reimportDesignTemplateFile = (
  templateId: number,
  payload: { file?: File | null; sourceFile?: File | null },
) => {
  const formData = new FormData();
  if (payload.file) formData.append('file', payload.file);
  if (payload.sourceFile) formData.append('sourceFile', payload.sourceFile);
  return api.post<DesignTemplateImportResult>(`/design-templates/${templateId}/reimport`, formData);
};
export interface DesignTemplateUsageRow {
  design_template_id: number;
  name: string;
  category_id?: number | null;
  category?: string | null;
  is_active: number;
  preview_url?: string | null;
  site_preview_url?: string | null;
  line_count: number;
  order_count: number;
  total_quantity: number;
  total_revenue: number;
  draft_count: number;
  last_used_at?: string | null;
  share_percent: number;
}

export interface DesignTemplateUsageAnalytics {
  period: {
    days: number | null;
    startDate: string;
    endDate?: string;
    allTime: boolean;
  };
  summary: {
    total_lines_with_template: number;
    distinct_templates_used: number;
    catalog_templates: number;
    unused_in_period: number;
    never_used_all_time: number;
  };
  by_template: DesignTemplateUsageRow[];
  by_category: Array<{
    category_id: number | null;
    category_name: string;
    line_count: number;
    order_count: number;
    total_quantity: number;
    share_percent: number;
  }>;
  unused_in_period: Array<{
    id: number;
    name: string;
    category_id?: number | null;
    category?: string | null;
    is_active: number;
    ever_used: boolean;
  }>;
}

export const getDesignTemplateUsageAnalytics = (params?: {
  period?: string;
  date_from?: string;
  date_to?: string;
  limit?: number;
}) => api.get<DesignTemplateUsageAnalytics>('/design-templates/analytics/usage', { params });

export const getPublicDesignTemplateCategories = () =>
  api.get<PublicDesignTemplateCategory[]>('/design-templates/public/categories');
export const getPublicDesignTemplates = (params?: { productId?: number; typeId?: number; sizeId?: string }) =>
  api.get<DesignTemplate[]>('/design-templates/public', { params });
export const getPublicDesignTemplate = (id: number) =>
  api.get<DesignTemplate>(`/design-templates/public/${id}`);

export interface PublicEditorBranding {
  logoUrl: string | null;
  organizationName: string | null;
}

export const getPublicEditorBranding = () =>
  api.get<PublicEditorBranding>('/public-editor/branding');

export const createPublicEditorDraft = (payload: Record<string, unknown>) =>
  api.post('/public-editor/drafts', payload);
export const getPublicEditorDraft = (token: string) =>
  api.get(`/public-editor/drafts/${encodeURIComponent(token)}`);
export const updatePublicEditorDraft = (token: string, patch: Record<string, unknown>) =>
  api.patch(`/public-editor/drafts/${encodeURIComponent(token)}`, patch);
export const listPublicEditorDraftFiles = (token: string) =>
  api.get<PublicEditorDraftFile[]>(`/public-editor/drafts/${encodeURIComponent(token)}/files`);
export const uploadPublicEditorDraftFile = (
  token: string,
  file: File,
  onUploadProgress?: (event: AxiosProgressEvent) => void,
) => {
  const formData = new FormData();
  formData.append('file', file);
  return api.post<PublicEditorDraftFile>(`/public-editor/drafts/${encodeURIComponent(token)}/files`, formData, { onUploadProgress });
};
export const finalizePublicEditorDraft = (token: string, payload: Record<string, unknown>) =>
  api.post(`/public-editor/drafts/${encodeURIComponent(token)}/finalize`, payload);

export const getOrderItemEditorProductionManifest = (orderId: number, orderItemId: number) =>
  api.get<Record<string, unknown>>(`/orders/${orderId}/items/${orderItemId}/editor-production-manifest`);

export interface PublicEditorDraftFile {
  id: number;
  draftId: number;
  filename: string;
  originalName: string;
  mime?: string | null;
  size: number;
  url: string;
  thumbUrl?: string | null;
  width?: number | null;
  height?: number | null;
  uploadStatus?: string | null;
  uploadError?: string | null;
}

export const createPublicEditorPreviewDraft = (payload: Record<string, unknown>) =>
  api.post('/public-editor/admin-preview/drafts', payload);
export const getPublicEditorPreviewDraft = (token: string) =>
  api.get(`/public-editor/admin-preview/drafts/${encodeURIComponent(token)}`);
export const updatePublicEditorPreviewDraft = (token: string, patch: Record<string, unknown>) =>
  api.patch(`/public-editor/admin-preview/drafts/${encodeURIComponent(token)}`, patch);
export const listPublicEditorPreviewDraftFiles = (token: string) =>
  api.get<PublicEditorDraftFile[]>(`/public-editor/admin-preview/drafts/${encodeURIComponent(token)}/files`);
export const uploadPublicEditorPreviewDraftFile = (
  token: string,
  file: File,
  onUploadProgress?: (event: AxiosProgressEvent) => void,
) => {
  const formData = new FormData();
  formData.append('file', file);
  return api.post<PublicEditorDraftFile>(`/public-editor/admin-preview/drafts/${encodeURIComponent(token)}/files`, formData, { onUploadProgress });
};
export const finalizePublicEditorPreviewDraft = (token: string, payload: Record<string, unknown>) =>
  api.post(`/public-editor/admin-preview/drafts/${encodeURIComponent(token)}/finalize`, payload);

export const createPublicEditorPreviewDraftFromOrderItem = (payload: { orderId: number; orderItemId: number }) =>
  api.post('/public-editor/admin-preview/from-order-item', payload);

// ─── Subtype Design Templates API ──────────────────────────────────────────────
// Привязка дизайн-шаблонов к подтипам продукта

export interface SubtypeDesignLink {
  id: number;
  product_id: number;
  type_id: number;
  /** id размера из typeConfigs[typeId].sizes[].id */
  size_id: string;
  design_template_id: number;
  sort_order: number;
  created_at: string;
  // joined from design_templates
  name: string;
  preview_url: string | null;
  site_preview_url?: string | null;
  uploaded_by_user_id?: number | null;
  category: string | null;
  is_active: number;
}

/** Список дизайнов, привязанных к подтипу (опционально — один размер) */
export const getSubtypeDesigns = (productId: number, typeId: number, sizeId?: string) =>
  api.get<SubtypeDesignLink[]>(`/products/${productId}/subtype-designs`, {
    params: { typeId, ...(sizeId ? { sizeId } : {}) },
  });

/** Привязать дизайн-шаблон к размеру подтипа */
export const addSubtypeDesign = (
  productId: number,
  typeId: number,
  designTemplateId: number,
  sizeId: string,
) =>
  api.post<SubtypeDesignLink>(`/products/${productId}/subtype-designs`, { typeId, designTemplateId, sizeId });

/** Отвязать дизайн-шаблон от подтипа */
export const removeSubtypeDesign = (productId: number, linkId: number) =>
  api.delete(`/products/${productId}/subtype-designs/${linkId}`);

/** Изменить порядок дизайнов подтипа */
export const reorderSubtypeDesigns = (
  productId: number,
  typeId: number,
  sizeId: string,
  orderedLinkIds: number[],
) =>
  api.put(`/products/${productId}/subtype-designs/reorder`, { typeId, sizeId, orderedLinkIds });

// Collage Templates API (шаблоны раскладки для коллажей в редакторе макетов)
export interface CollageLayoutCell {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CollageLayout {
  cells: CollageLayoutCell[];
}

export interface CollageTemplate {
  id: number;
  name: string | null;
  photo_count: number;
  layout: string;
  layoutParsed?: CollageLayout;
  padding_default: number;
  sort_order: number;
  is_active: number;
  created_at?: string;
  updated_at?: string;
}

export const getCollageTemplates = (params?: { photo_count?: number; only_suitable?: boolean }) => {
  const search = new URLSearchParams();
  if (params?.photo_count != null) search.set('photo_count', String(params.photo_count));
  if (params?.only_suitable) search.set('only_suitable', 'true');
  const q = search.toString();
  return api.get<CollageTemplate[]>(`/collage-templates${q ? `?${q}` : ''}`);
};

export const getCollageTemplate = (id: number) => api.get<CollageTemplate>(`/collage-templates/${id}`);

// --- Клиентская бонусная система (правила сайта printcore.by) ---
export type CustomerBonusKind = 'earned' | 'spent' | 'refund' | 'adjust';

export interface CustomerBonusTransaction {
  id: number;
  customerId: number;
  orderId: number | null;
  orderNumber: string;
  kind: CustomerBonusKind;
  amount: number;
  note: string;
  createdByUserId: number | null;
  createdByName: string | null;
  createdAt: string;
}

export interface CustomerBonusAccount {
  eligible: boolean;
  balance: number;
  totalEarned: number;
  totalSpent: number;
  totalRefunded: number;
  totalAdjusted: number;
  pendingEarn: number;
  earnRate: number;
  cap: number;
  maxRedeemRatio: number;
  transactions: CustomerBonusTransaction[];
}

export const getCustomerBonuses = (customerId: number) =>
  api.get<CustomerBonusAccount>(`/customers/${customerId}/bonuses`);

export const adjustCustomerBonuses = (customerId: number, payload: { amount: number; note: string }) =>
  api.post<CustomerBonusAccount>(`/customers/${customerId}/bonuses/adjust`, payload);

export const spendOrderBonuses = (orderId: number, amount: number) =>
  api.post<{ bonusSpent: number; balance: number | null }>(`/orders/${orderId}/bonuses/spend`, { amount });

export const refundOrderBonuses = (orderId: number, note?: string) =>
  api.post<{ refunded: number; balance: number | null }>(`/orders/${orderId}/bonuses/refund`, note ? { note } : {});
