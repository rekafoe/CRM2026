// Улучшенные типы для лучшей типизации
export type LaminationType = 'none' | 'matte' | 'glossy';
export type PaymentMethod = 'online' | 'offline' | 'telegram';
export type OrderStatus = 'new' | 'in_production' | 'ready_to_ship' | 'shipped' | 'completed';

// Реэкспорт типов калькулятора из shared, чтобы импорты вида "../../types" работали консистентно
import type { Customer } from '../../shared/types/entities';
import type { WebsiteOrderDelivery } from './types/websiteOrderDelivery';
export type {
  Customer,
  CustomerLegalDocument,
  CustomerLegalLedger,
  CustomerLegalPayment,
  ProductSpecs,
  CalculationResult,
} from '../../shared/types/entities';

export interface ItemParams {
  description: string;
  /** Итог от калькулятора — источник истины для отображения суммы */
  storedTotalCost?: number;
  /** ID принтера (дублируется в колонку, fallback при загрузке) */
  printerId?: number;
  paperDensity?: number;
  paperName?: string;
  /** Свободная суть позиции: ламинация, ширина рулона и прочие параметры оператора. */
  characteristics?: string;
  lamination?: LaminationType;
  specifications?: {
    sides?: number;
    sheets?: number;
    waste?: number;
    clicks?: number;
    [key: string]: any;
  };
  materials?: Array<{
    material: { id: number; name: string };
    quantity: number;
  }>;
  services?: string[];
  productionTime?: string;
  productType?: string;
  urgency?: 'standard' | 'urgent' | 'online' | 'promo';
  /** Тип цены для заказов с сайта: срочно (+50%), онлайн (−15%), промо (−30%), спец.предложение (−45%) */
  priceType?: 'urgent' | 'online' | 'promo' | 'special';
  customerType?: 'regular' | 'vip' | 'wholesale';
  estimatedDelivery?: string;
  sheetsNeeded?: number;
  piecesPerSheet?: number;
  formatInfo?: string;
  parameterSummary?: Array<{ key?: string; label: string; value: string }>;
  productId?: number;
  productName?: string;
  operator_percent?: number;
  operatorPercent?: number;
  /** Позиция сохранена, но резерв склада не создан: доступно меньше, чем нужно. */
  materialShortage?: {
    items: Array<{
      materialId: number;
      name: string;
      available: number;
      required: number;
    }>;
  };
  layout?: {
    sheetsNeeded?: number;
    itemsPerSheet?: number;
    sheetSize?: string;
    wastePercentage?: number;
  };
  /** Состояние редактора макетов (позиции фото и т.д.) */
  designState?: Record<string, unknown>;
  /** Token пользовательского draft из онлайн-редактора. */
  editorDraftToken?: string;
  /** Режим редактора, в котором создан draft. */
  editorDraftMode?: 'single' | 'multipage' | 'photo_batch' | 'souvenir_3d' | string;
  /** Сувенирка: editorKind + printAreas дублируются из продукта/draft. */
  editorKind?: 'flat' | 'souvenir_3d' | string;
  printAreas?: unknown;
  /** Выбранные параметры редактора, перенесённые из draft. */
  selectedEditorParams?: Record<string, unknown>;
  /** Пакетная фотопечать: группы по размерам и список фото с crop/quantity. */
  photoBatch?: {
    groups?: Array<{
      groupSizeId: string;
      groupLabel: string;
      targetSizeMm: { width: number; height: number };
      quantity: number;
      items?: Array<{
        fileId: number;
        originalName: string;
        quantity: number;
        fitMode: 'cover' | 'contain';
        rotation: number;
        crop: { x: number; y: number; w: number; h: number };
      }>;
    }>;
    totalFiles?: number;
    totalQuantity?: number;
  };
  /** ID шаблона дизайна из design_templates */
  designTemplateId?: number;
  /** Preflight: макет принят в заказ, но есть blocking issues (пустые поля и т.д.) */
  layoutIncomplete?: boolean;
  layoutIssues?: Array<{
    id: string;
    level: 'error' | 'warning';
    message: string;
    pageIndex: number;
  }>;
  /** Человекочитаемый путь для менеджера (страница/поле) */
  layoutReviewPath?: string;
  /** Группа открыток: несколько draft в одной позиции (см. ADR) */
  editorLayoutGroup?: {
    groupKey?: string;
    slots?: Array<{ editorDraftToken?: string; label?: string }>;
  };
}

export interface Item {
  id: number;
  type: string;
  params: ItemParams;
  price: number;
  quantity: number; // Убираем optional для лучшей типизации
  /** При добавлении в заказ: итог от калькулятора; бэкенд по нему округляет и сохраняет price и storedTotalCost */
  totalCost?: number;
  printerId?: number;
  sides: number; // Убираем optional
  sheets: number; // Убираем optional
  waste: number; // Убираем optional
  clicks: number; // Убираем optional
  /** Исполнитель — оператор, выполняющий эту позицию */
  executor_user_id?: number | null;
  // Информация о листах SRA3
  sheetsNeeded?: number;
  piecesPerSheet?: number;
  formatInfo?: string;
  created_at?: string;
  updated_at?: string;
  /** Итог позиции с API (storedTotalCost ?? price×qty + serviceCost) */
  lineTotal?: number;
  serviceCost?: number;
}

export interface Order {
  id: number;
  number: string;
  status: number;
  created_at: string;
  userId?: number;
  /** Контактёр — создал заказ, общался с клиентом */
  contact_user_id?: number | null;
  /** День создания. Не сдвигается, когда заказ передают и created_at переносится. */
  opened_on?: string | null;
  /** Ответственный — оператор, выполняющий заказ */
  responsible_user_id?: number | null;
  /**
   * Заказ попал в список текущего пользователя, потому что его назначили
   * исполнителем хотя бы по одной позиции (не владелец заказа).
   */
  assigned_as_executor?: boolean | number;
  // Источник заказа
  source?: 'crm' | 'website' | 'telegram' | 'mini_app';
  // Customer information
  customerName?: string;
  customerPhone?: string;
  customerEmail?: string;
  customer_id?: number | null;
  customer?: Customer;
  // Payment information
  prepaymentAmount?: number;
  prepaymentStatus?: string;
  /** Дата последнего изменения предоплаты (день кассы при оплате из пула) */
  prepaymentUpdatedAt?: string | null;
  /** Скидка на заказ (%): 0, 5, 10, 15, 20, 25 */
  discount_percent?: number;
  /** Источник скидки: none | auto_legal | manual | approved_override | customer_personal */
  discount_source?: 'none' | 'auto_legal' | 'manual' | 'approved_override' | 'customer_personal';
  /** Зафиксирована ли скидка (после выпуска документа или завершения заказа) */
  discount_locked?: number | boolean;
  /** Расшифровка расчёта авто-скидки юрлица (JSON) */
  discount_breakdown_json?: string | null;
  /** Списанные клиентские бонусы, BYN */
  bonus_spent?: number;
  bonusSpent?: number;
  /** Канал оплаты: cash (касса), invoice (счёт), not_cashed (не пробивался) */
  payment_channel?: 'cash' | 'invoice' | 'not_cashed' | 'internal';
  paymentUrl?: string;
  paymentId?: string;
  paymentMethod?: PaymentMethod;
  // Order items
  items: Item[];
  // Additional metadata
  /** Подытог по позициям (до скидки), с API */
  subtotal?: number;
  /** Сумма скидки в BYN, с API */
  discountAmount?: number;
  /** Итог после скидки, с API */
  totalAmount?: number;
  /** Долг клиента (totalAmount − prepayment), с API */
  debt?: number;
  notes?: string;
  /** Способ получения / доставка (заказ с сайта) */
  delivery?: WebsiteOrderDelivery;
  /** Точка исполнения */
  fulfillment_department_id?: number | null;
  fulfillment_department_name?: string | null;
  fulfillment_department_code?: string | null;
  priority?: 'low' | 'normal' | 'high' | 'urgent';
  estimatedCompletion?: string;
  actualCompletion?: string;
  // Soft cancel marker for online orders
  is_cancelled?: number;
  /** True в «Выданные заказы»: заказ выдал текущий пользователь (debt_closed_events.issued_by). */
  issued_by_me?: boolean | number;
}

export interface OrderActivityEvent {
  id: string;
  order_id: number;
  event_type: string;
  message: string;
  old_value?: string | null;
  new_value?: string | null;
  comment?: string | null;
  user_id?: number | null;
  user_name?: string | null;
  created_at: string;
  meta?: Record<string, unknown> | null;
}

export interface OrderActivityResponse {
  order_id: number;
  notes: string;
  events: OrderActivityEvent[];
}

export interface PresetExtra {
  name: string;
  price: number;
  type: 'checkbox' | 'number';
  unit?: string;
}

export interface PresetItem {
  description: string;
  price: number;
}

export interface PresetCategory {
  category: string;
  color: string;
  items: PresetItem[];
  extras: PresetExtra[];
}
export interface Material {
  id: number;
  name: string;
  description?: string;
  unit: string;
  quantity: number;
  category_id?: number | null;
  category_name?: string;
  material_type_id?: number | null;
  material_type_name?: string;
  material_kind?: 'sheet' | 'roll' | 'consumable' | 'area';
  supplier_id?: number | null;
  supplier_name?: string;
  min_quantity?: number;
  sheet_price_single?: number;
  purchase_price?: number;
  price?: number;
  sheet_width?: number;
  sheet_height?: number;
  density?: number;
  sheet_thickness_mm?: number | null;
  spine_thickness_mm?: number | null;
  channel_min_mm?: number | null;
  channel_max_mm?: number | null;
  finish?: string;
}

export interface MaterialRow {
  materialId: number;
  qtyPerItem: number;
  name: string;
  unit: string;
  quantity: number;
}

// Document Templates
export interface DocumentTemplate {
  id: number;
  name: string;
  type: 'contract' | 'act' | 'invoice' | 'tn';
  file_path: string;
  created_at: string;
  updated_at: string;
  is_default: boolean;
}

export interface TemplateData {
  customerName?: string;
  companyName?: string;
  legalName?: string;
  legalAddress?: string;
  taxId?: string;
  bankDetails?: string;
  authorizedPerson?: string;
  signerPosition?: string;
  signerPositionGenitive?: string;
  signerName?: string;
  signerNameGenitive?: string;
  authorityBasis?: string;
  executorName?: string;
  executorNameGenitive?: string;
  executorAuthorityBasis?: string;
  executorAuthorizedPerson?: string;
  contractNumber?: string;
  contractDate?: string;
  orders?: Array<{
    number: string;
    date: string;
    amount: number;
    status: string;
  }>;
  // Детализированные позиции для актов и счетов
  orderItems?: Array<{
    number: number; // Порядковый номер в таблице
    name: string; // Наименование работы/услуги
    unit: string; // Единица измерения (шт, м², лист и т.д.)
    quantity: number; // Количество
    price: number; // Цена за единицу
    amount: number; // Сумма (quantity * price)
    vatRate?: string; // Ставка НДС (например, "Без НДС" или "20%")
    vatAmount?: number; // Сумма НДС
    totalWithVat?: number; // Всего с НДС
  }>;
  totalAmount?: number;
  [key: string]: any;
}
// frontend/src/types.ts
export interface DailyReport {
  id: number;
  report_date: string;
  orders_count: number;
  total_revenue: number;
  created_at: string;
  updated_at?: string;
  user_id?: number;
  user_name?: string | null;
  cash_actual?: number;
  /** Долги, закрытые этим пользователем в день отчёта (выдал заказ). Сдельная — у создателя заказа. */
  debt_closed_issued_by_me?: number;
  // Полная информация о заказах в отчёте
  orders?: Order[];
  // Метаданные отчёта
  report_metadata?: {
    total_orders: number;
    total_revenue: number;
    orders_by_status: Record<number, number>;
    revenue_by_status: Record<number, number>;
    created_by: number;
    last_modified: string;
  };
}

export interface UserRef { id: number; name: string }

export interface OrderFile {
  id: number;
  orderId: number;
  /** id позиции заказа (items), null — файл без привязки */
  orderItemId?: number | null;
  filename: string;
  originalName?: string;
  mime?: string;
  size?: number;
  uploadedAt: string;
  approved: number;
  approvedAt?: string;
  approvedBy?: number;
  storage?: 'local' | 's3' | string;
  externalProvider?: string | null;
  externalBucket?: string | null;
  externalKey?: string | null;
  externalUrl?: string | null;
  externalStatus?: 'ready' | 'processing' | 'failed' | string;
  artifactType?: string | null;
  checksum?: string | null;
  partNumber?: number | null;
  metadata?: string | null;
  hasExternalUrl?: boolean;
  hasExternalKey?: boolean;
  hasExternalBucket?: boolean;
  hasExternalMetadata?: boolean;
  /** Второй PDF, собранный на бэкенде CRM. */
  builtByCrm?: boolean;
}

export interface Printer {
  id: number;
  code: string;
  name: string;
  technology_code?: string | null;
  counter_unit?: 'sheets' | 'meters' | 'm2';
  max_width_mm?: number | null;
  color_mode?: 'bw' | 'color' | 'both';
  printer_class?: 'office' | 'pro';
  department_id?: number | null;
  department_name?: string | null;
  price_single?: number | null;
  price_duplex?: number | null;
  price_per_meter?: number | null;
  price_bw_single?: number | null;
  price_bw_duplex?: number | null;
  price_color_single?: number | null;
  price_color_duplex?: number | null;
  price_bw_per_meter?: number | null;
  price_color_per_meter?: number | null;
  is_active?: number;
}

// API Response types
export interface ApiResponse<T = any> {
  data: T | null;
  message?: string;
  success: boolean;
  error?: string | ApiError;
}

export interface PaginatedResponse<T> extends ApiResponse<T[]> {
  pagination: {
    page: number;
    limit: number;
    total: number;
    totalPages: number;
  };
}

// Error types
export interface ApiError {
  message: string;
  code: string;
  details?: Record<string, any>;
  timestamp: string;
}

// Form validation types
export interface ValidationError {
  field: string;
  message: string;
  code: string;
}

export interface FormState<T> {
  data: T;
  errors: ValidationError[];
  isSubmitting: boolean;
  isDirty: boolean;
  isValid: boolean;
}

// User roles and permissions
export type UserRole = 'admin' | 'manager' | 'viewer';
export type Permission = 'read' | 'write' | 'delete' | 'admin';

export interface User {
  id: number;
  name: string;
  email: string;
  role: UserRole;
  permissions: Permission[];
  isActive: boolean;
  lastLogin?: string;
  created_at: string;
  // Back-compat (старое поле)
  createdAt?: string;
}

// App-level configuration constants
export const APP_CONFIG = {
  storage: {
    token: 'crmToken',
    role: 'crmRole',
    sessionDate: 'crmSessionDate',
    userId: 'crmUserId'
  },
  apiBase: '/api',
  pagination: {
    defaultLimit: 20,
    maxLimit: 100
  },
  validation: {
    minPasswordLength: 8,
    maxFileSize: 10 * 1024 * 1024, // 10MB
    allowedFileTypes: ['image/jpeg', 'image/png', 'application/pdf']
  }
} as const

