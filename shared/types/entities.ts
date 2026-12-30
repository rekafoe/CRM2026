// Основные сущности системы

export interface User {
  id: number;
  name: string;
  email: string;
  role: 'admin' | 'user' | 'manager';
  created_at: string;
  updated_at: string;
  last_login?: string;
  is_active: boolean;
}

/** Учёт документов, выданных юридическому лицу (даты формирования и возврата к нам). */
export interface CustomerLegalDocument {
  id: number;
  customer_id: number;
  /** С каким заказом связана выдача/учёт (если null — старые записи или сводно по периоду) */
  order_id?: number | null;
  title: string;
  document_kind: string | null;
  issued_at: string;
  returned_at: string | null;
  notes: string | null;
  /** Сохранённый файл выданного документа. Пусто у записей, внесённых вручную. */
  issued_document_id?: number | null;
  created_at: string;
  updated_at: string;
}

export interface CustomerLegalPaymentFile {
  id: number;
  original_name: string;
  mime: string | null;
  size: number;
}

export interface CustomerLegalPayment {
  id: number;
  customer_id: number;
  amount: number;
  paid_at: string;
  notes: string | null;
  created_by: number | null;
  created_by_name: string | null;
  created_at: string;
  files: CustomerLegalPaymentFile[];
}

export interface CustomerLegalLedger {
  manager_name: string | null;
  /** Положительный баланс — клиент должен нам. Отрицательный — переплата. */
  balance: number;
  debit_total: number;
  credit_total: number;
  order: {
    included: boolean;
    debit: number;
    /** Оплата, уже зачтённая по этому заказу. */
    collected?: number;
    skip: 'cancelled' | 'waiting' | 'internal' | 'zero' | 'not_found' | null;
  } | null;
  last_document: {
    title: string;
    document_kind: string | null;
    number: string | null;
    order_id: number | null;
    order_number: string | null;
    issued_at: string;
  } | null;
  payments: CustomerLegalPayment[];
}

export interface Customer {
  id: number;
  type: 'individual' | 'legal';
  // Поля для физ. лица
  first_name?: string;
  last_name?: string;
  middle_name?: string;
  // Поля для юр. лица
  company_name?: string;
  legal_name?: string;
  tax_id?: string;
  bank_details?: string;
  authorized_person?: string;
  signer_position?: string;
  signer_position_genitive?: string;
  signer_name?: string;
  signer_name_genitive?: string;
  authority_basis?: string;
  /** Пользователь CRM, который ведёт этого клиента и подписывает его документы. */
  manager_user_id?: number | null;
  /** Группа компаний (холдинг) для скидок юрлиц. */
  legal_group_id?: number | null;
  manager_name?: string | null;
  manager_name_genitive?: string | null;
  manager_signing_basis?: string | null;
  // Общие поля
  phone?: string;
  email?: string;
  address?: string;
  notes?: string;
  /** Персональная скидка клиента (%): 0, 5, 10, 15, 20, 25 (только админ) */
  discount_percent?: number;
  /** 1 = рассылки разрешены, 0 = клиент отказался */
  marketing_opt_in?: number;
  email_unsubscribed_at?: string | null;
  unsubscribe_token?: string;
  /** Откуда пришёл клиент (для статистики). crm — создание вручную в CRM. */
  source?: 'crm' | 'website' | 'telegram' | 'mini_app';
  created_at: string;
  updated_at: string;
  /** Список клиентов: последний заказ */
  last_order_at?: string | null;
  last_order_amount?: number | null;
}

export interface Order {
  id: number;
  customer_name: string;
  customer_phone: string;
  customer_email?: string;
  customer_id?: number; // Связь с таблицей customers
  customer?: Customer; // Полная информация о клиенте
  status: string;
  notes?: string;
  total_amount?: number;
  prepaid_amount?: number;
  created_at: string;
  updated_at: string;
  completed_at?: string;
  items?: OrderItem[];
  files?: OrderFile[];
  user_id?: number;
  user?: User;
}

export interface OrderItem {
  id: number;
  order_id: number;
  product_name: string;
  quantity: number;
  price: number;
  specifications: any;
  created_at: string;
  updated_at: string;
}

export interface Material {
  id: number;
  name: string;
  description?: string;
  category_id?: number;
  category_name?: string;
  category_color?: string;
  material_type_id?: number;
  material_type_name?: string;
  material_kind?: MaterialKind;
  quantity: number;
  unit: string;
  price: number; // Для совместимости с фронтендом (отпускная)
  sheet_price_single?: number; // Отпускная цена (калькулятор)
  purchase_price?: number; // Закупочная цена (склад / аналитика)
  supplier_id?: number;
  supplier_name?: string;
  supplier_contact?: string;
  finish?: string;
  density?: number;
  /** Эталонная толщина одного листа этой плотности, мм. */
  sheet_thickness_mm?: number | null;
  /** Часть крышки под сшивку, мм. В канал идёт она, не толщина лица. */
  spine_thickness_mm?: number | null;
  /** Канал подходит, если толщина блока в мм попадает в диапазон. */
  channel_min_mm?: number | null;
  channel_max_mm?: number | null;
  sheet_width?: number;
  sheet_height?: number;
  printable_width?: number;
  printable_height?: number;
  min_stock_level?: number;
  max_stock_level?: number;
  location?: string;
  barcode?: string;
  sku?: string;
  notes?: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  category?: Category;
  supplier?: Supplier;
  // Поля для типов бумаги
  is_paper_type?: boolean;
  paper_type_id?: number;
  paper_densities?: { [density: number]: number }; // Плотности и цены
  // Поля для резервирования
  reserved_quantity?: number; // Зарезервированное количество
  available_quantity?: number; // Доступное количество (quantity - reserved_quantity)
}

export type MaterialKind = 'sheet' | 'roll' | 'consumable' | 'area';

export interface MaterialType {
  id: number;
  category_id: number;
  category_name?: string;
  name: string;
  code?: string | null;
  description?: string | null;
  is_active?: boolean | number;
  materials_count?: number;
  created_at?: string;
  updated_at?: string;
}

export interface MaterialReservation {
  id: number;
  material_id: number;
  order_id?: number;
  quantity_reserved: number;
  reserved_at: string;
  expires_at?: string;
  status: 'active' | 'fulfilled' | 'cancelled' | 'expired';
  reserved_by?: number;
  notes?: string;
  created_at: string;
  updated_at: string;
  material?: Material;
  order?: any; // Order interface
  user?: any; // User interface
}

export interface MaterialReservationHistory {
  id: number;
  reservation_id: number;
  action: 'created' | 'updated' | 'fulfilled' | 'cancelled' | 'expired';
  old_quantity?: number;
  new_quantity?: number;
  changed_by?: number;
  reason?: string;
  created_at: string;
}

export interface DailyReport {
  id: number;
  date: string;
  user_id: number;
  total_orders: number;
  total_revenue: number;
  materials_used: any;
  created_at: string;
  updated_at: string;
  user?: User;
}

export interface OrderFile {
  id: number;
  order_id: number;
  filename: string;
  original_name: string;
  file_path: string;
  file_size: number;
  mime_type: string;
  is_approved: boolean;
  created_at: string;
  updated_at: string;
  storage?: 'local' | 's3' | string;
  external_provider?: string | null;
  external_bucket?: string | null;
  external_key?: string | null;
  external_url?: string | null;
  external_status?: 'ready' | 'processing' | 'failed' | string;
  artifact_type?: string | null;
  checksum?: string | null;
  part_number?: number | null;
  metadata?: string | null;
}

export interface Printer {
  id: number;
  name: string;
  model: string;
  location: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface PrinterCounter {
  id: number;
  printer_id: number;
  counter_type: 'black' | 'color' | 'total';
  value: number;
  date: string;
  created_at: string;
  updated_at: string;
}

export interface ProductMaterial {
  id: number;
  product_type: string;
  material_id: number;
  quantity_per_unit: number;
  created_at: string;
  updated_at: string;
  material?: Material;
}

// Дополнительные типы для калькулятора
export interface ProductSpecs {
  productType: string;
  format: string;
  quantity: number;
  sides: 1 | 2;
  paperType: string;
  paperDensity: number;
  lamination: 'none' | 'matte' | 'glossy';
  priceType: 'standard' | 'urgent' | 'superUrgent' | 'online' | 'promo' | 'express';
  customerType: 'regular' | 'vip';
  pages?: number;
  magnetic?: boolean;
  cutting?: boolean;
  folding?: boolean;
  roundCorners?: boolean;
  urgency?: 'standard' | 'urgent' | 'superUrgent';
  vipLevel?: 'bronze' | 'silver' | 'gold' | 'platinum';
  specialServices?: string[];
  materialType?: 'office' | 'coated' | 'designer' | 'selfAdhesive';
}

export interface CalculationResult {
  productName: string;
  specifications: ProductSpecs;
  materials: Array<{
    name: string;
    quantity: number;
    price: number;
  }>;
  totalCost: number;
  pricePerItem: number;
  productionTime: string;
}

// Типы для конфигурации
export interface ProductConfig {
  name: string;
  description?: string;
  formats: string[];
  paperDensities: number[];
  laminations: string[];
  sides: number[];
  pages?: number[];
  magnetic?: boolean;
  cutting?: boolean;
  folding?: boolean;
  roundCorners?: boolean;
}

export interface PricingTier {
  name: string;
  multiplier: number;
  description?: string;
}

export interface VolumeDiscount {
  minQuantity: number;
  maxQuantity?: number;
  discountPercent: number;
}

export interface LoyaltyDiscount {
  customerType: string;
  discountPercent: number;
}

// Типы для складского учета
export interface Category {
  id: number;
  name: string;
  description?: string;
  color?: string;
  created_at: string;
  updated_at: string;
}

export interface Supplier {
  id: number;
  name: string;
  // Фактическое поле в БД/бэкенде
  contact_person?: string;
  // Back-compat для старого фронта (постепенно убрать)
  contact?: string;
  email?: string;
  phone?: string;
  address?: string;
  notes?: string;
  is_active: boolean;
  created_at: string;
  updated_at: string;
}

export interface MaterialAlert {
  id: number;
  material_id: number;
  alert_type: 'low_stock' | 'out_of_stock' | 'expiring' | 'reorder';
  threshold_value?: number;
  is_active: boolean;
  created_at: string;
  updated_at: string;
  material?: Material;
}

export interface InventoryTransaction {
  id: number;
  material_id: number;
  transaction_type: 'in' | 'out' | 'adjustment' | 'transfer';
  quantity: number;
  reason: string;
  user_id: number;
  created_at: string;
  updated_at: string;
  material?: Material;
  user?: User;
}
