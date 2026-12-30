import { randomBytes } from 'crypto'
import { readEmailConsent } from '../../../services/customerEmailMarketingService'
import { getDb } from '../../../config/database'
import { sqlOrderTotalAfterDiscount } from '../../../utils/orderAmountsSql'
import { notWaitingStatusSql } from '../../../utils/orderFulfillmentScope'
import { hasColumn } from '../../../utils/tableSchemaCache'

const CUSTOMER_SOURCE_VALUES = new Set(['crm', 'website', 'telegram', 'mini_app'])

export const ALLOWED_CUSTOMER_DISCOUNT_PERCENTS = new Set([0, 5, 10, 15, 20, 25])

export function normalizeCustomerDiscountPercent(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0
  if (typeof value === 'boolean') {
    throw new Error('Персональная скидка клиента должна быть 0, 5, 10, 15, 20 или 25%')
  }
  const n = Number(value)
  if (!Number.isFinite(n) || !ALLOWED_CUSTOMER_DISCOUNT_PERCENTS.has(n)) {
    throw new Error('Персональная скидка клиента должна быть 0, 5, 10, 15, 20 или 25%')
  }
  return n
}

function normalizeCustomerSource(input?: string | null): 'crm' | 'website' | 'telegram' | 'mini_app' {
  const s = input != null && String(input).trim() ? String(input).trim() : 'crm'
  return (CUSTOMER_SOURCE_VALUES.has(s) ? s : 'crm') as 'crm' | 'website' | 'telegram' | 'mini_app'
}

// Интерфейс Customer определен локально, так как shared/types может быть недоступен в backend
export interface Customer {
  id: number;
  type: 'individual' | 'legal';
  first_name?: string;
  last_name?: string;
  middle_name?: string;
  company_name?: string;
  legal_name?: string;
  tax_id?: string;
  bank_details?: string;
  authorized_person?: string;
  /** Должность в именительном падеже, строка подписи. */
  signer_position?: string;
  /** Должность в родительном падеже, «в лице». */
  signer_position_genitive?: string;
  /** ФИО в именительном падеже. */
  signer_name?: string;
  /** ФИО в родительном падеже, для договора. */
  signer_name_genitive?: string;
  /** Устав, доверенность и т.п. */
  authority_basis?: string;
  /** Пользователь CRM, который ведёт клиента и подписывает его документы. */
  manager_user_id?: number | null;
  /** Группа компаний / холдинг для расчёта скидок юрлиц. */
  legal_group_id?: number | null;
  manager_name?: string | null;
  manager_name_genitive?: string | null;
  manager_signing_basis?: string | null;
  phone?: string;
  email?: string;
  address?: string;
  notes?: string;
  /** Персональная скидка клиента (%): 0, 5, 10, 15, 20, 25 (только админ) */
  discount_percent?: number;
  /** 1 = рассылки разрешены; учитывается вместе с email_unsubscribed_at */
  marketing_opt_in?: number;
  email_unsubscribed_at?: string | null;
  unsubscribe_token?: string;
  created_at: string;
  updated_at: string;
  /** Дата последнего заказа (по данным БД) */
  last_order_at?: string | null;
  /** Сумма последнего заказа с учётом скидки (как в CRM) */
  last_order_amount?: number | null;
  /** Источник: crm — вручную в CRM; website, telegram, mini_app — каналы */
  source?: 'crm' | 'website' | 'telegram' | 'mini_app';
}

export class CustomerService {
  private static readonly CACHE_TTL_MS = 5 * 60 * 1000;
  private static allCustomersCache: { data: Customer[]; fetchedAt: number } | null = null;

  private static invalidateCustomersCache() {
    this.allCustomersCache = null;
  }

  private static async getAllCustomersCached(): Promise<Customer[]> {
    const now = Date.now();
    if (this.allCustomersCache && now - this.allCustomersCache.fetchedAt < this.CACHE_TTL_MS) {
      return this.allCustomersCache.data;
    }
    const db = await getDb();
    const rows = await db.all(
      `SELECT c.*, u.name AS manager_name
       FROM customers c
       LEFT JOIN users u ON u.id = c.manager_user_id
       ORDER BY c.created_at DESC`
    );
    const data = rows.map(this.mapRowToCustomer);
    this.allCustomersCache = { data, fetchedAt: now };
    return data;
  }

  private static normalizeSearchValue(value: string): string {
    return value
      .toLowerCase()
      .replace(/[^a-zа-я0-9]+/gi, ' ')
      .trim();
  }

  private static getTrigrams(text: string): Set<string> {
    const normalized = this.normalizeSearchValue(text);
    if (!normalized) return new Set();
    const padded = `  ${normalized}  `;
    const trigrams = new Set<string>();
    for (let i = 0; i <= padded.length - 3; i += 1) {
      trigrams.add(padded.slice(i, i + 3));
    }
    return trigrams;
  }

  private static trigramSimilarity(a: string, b: string): number {
    const aGrams = this.getTrigrams(a);
    const bGrams = this.getTrigrams(b);
    if (aGrams.size === 0 || bGrams.size === 0) return 0;
    let intersection = 0;
    aGrams.forEach((gram) => {
      if (bGrams.has(gram)) intersection += 1;
    });
    const union = aGrams.size + bGrams.size - intersection;
    return union === 0 ? 0 : intersection / union;
  }

  private static buildCustomerSearchText(customer: Customer): string {
    return [
      customer.first_name,
      customer.last_name,
      customer.middle_name,
      customer.company_name,
      customer.legal_name,
      customer.tax_id,
      customer.phone,
      customer.email,
      customer.manager_name,
    ]
      .filter(Boolean)
      .join(' ');
  }

  /**
   * Дата и сумма последнего заказа.
   * Сначала выбирается один заказ на клиента, сумма позиций считается только для этих заказов.
   */
  private static async attachLastOrderStats(customers: Customer[]): Promise<Customer[]> {
    if (customers.length === 0) return customers;
    const db = await getDb();
    const map = new Map<number, { last_order_at: string; last_order_amount: number }>();
    const chunkSize = 400;
    const lastOrderAmountSql = sqlOrderTotalAfterDiscount('o.id', 'COALESCE(o.discount_percent, 0)');

    for (let offset = 0; offset < customers.length; offset += chunkSize) {
      const ids = customers.slice(offset, offset + chunkSize).map((c) => c.id);
      const ph = ids.map(() => '?').join(',');
      const latest = (await db.all(
        `
        SELECT customer_id, order_id, last_order_at
        FROM (
          SELECT
            o.customer_id AS customer_id,
            o.id AS order_id,
            COALESCE(o.created_at, o.createdAt) AS last_order_at,
            ROW_NUMBER() OVER (
              PARTITION BY o.customer_id
              ORDER BY datetime(COALESCE(o.created_at, o.createdAt)) DESC, o.id DESC
            ) AS rn
          FROM orders o
          WHERE o.customer_id IN (${ph})
            AND ${notWaitingStatusSql('o.status')}
        )
        WHERE rn = 1
        `,
        ids
      )) as Array<{ customer_id: number; order_id: number; last_order_at: string }>;

      if (latest.length === 0) continue;

      const orderIds = latest.map((row) => row.order_id);
      const orderPh = orderIds.map(() => '?').join(',');
      const amounts = (await db.all(
        `
        SELECT o.id AS order_id, ${lastOrderAmountSql} AS last_order_amount
        FROM orders o
        WHERE o.id IN (${orderPh})
        `,
        orderIds
      )) as Array<{ order_id: number; last_order_amount: number }>;
      const amountByOrder = new Map(amounts.map((row) => [row.order_id, row.last_order_amount]));

      latest.forEach((row) => {
        map.set(row.customer_id, {
          last_order_at: row.last_order_at,
          last_order_amount: amountByOrder.get(row.order_id) ?? 0,
        });
      });
    }

    return customers.map((c) => {
      const s = map.get(c.id);
      if (!s) {
        return { ...c, last_order_at: null, last_order_amount: null };
      }
      return {
        ...c,
        last_order_at: s.last_order_at,
        last_order_amount: s.last_order_amount,
      };
    });
  }

  private static filterCustomers(
    allCustomers: Customer[],
    filters?: { type?: 'individual' | 'legal'; search?: string }
  ): Customer[] {
    const typeFiltered = filters?.type
      ? allCustomers.filter((customer) => customer.type === filters.type)
      : allCustomers;

    if (!filters?.search) return typeFiltered;

    const queryText = String(filters.search || '');
    const normalizedQuery = this.normalizeSearchValue(queryText);
    const directMatches = typeFiltered.filter((customer) => {
      const haystack = this.normalizeSearchValue(this.buildCustomerSearchText(customer));
      return haystack.includes(normalizedQuery);
    });
    if (directMatches.length > 0) return directMatches;

    return typeFiltered
      .map((customer) => ({
        customer,
        score: this.trigramSimilarity(this.buildCustomerSearchText(customer), queryText),
      }))
      .filter((item) => item.score >= 0.2)
      .sort((a, b) => b.score - a.score)
      .slice(0, 20)
      .map((item) => item.customer);
  }

  /**
   * Список клиентов. Поиск остаётся в JS: SQLite LOWER не приводит кириллицу.
   * includeStats=false пропускает суммы заказов (селектор в заказе).
   * limit/offset режут уже отфильтрованный список до расчёта сумм.
   */
  static async getAllCustomers(filters?: {
    type?: 'individual' | 'legal'
    search?: string
    includeStats?: boolean
    limit?: number
    offset?: number
  }): Promise<{ customers: Customer[]; total: number }> {
    const matched = this.filterCustomers(await this.getAllCustomersCached(), filters);
    const total = matched.length;
    const offset = Math.max(0, filters?.offset ?? 0);
    const limit = filters?.limit != null && filters.limit > 0 ? filters.limit : undefined;
    const page = limit != null ? matched.slice(offset, offset + limit) : matched.slice(offset);
    const customers = filters?.includeStats === false ? page : await this.attachLastOrderStats(page);
    return { customers, total };
  }

  /**
   * Получить клиента по ID
   */
  static async getCustomerById(id: number): Promise<Customer | null> {
    const db = await getDb()
    const hasBasis = await hasColumn('users', 'signing_basis').catch(() => false)
    const hasGenitive = await hasColumn('users', 'name_genitive').catch(() => false)
    const row = await db.get(
      `SELECT c.*, u.name AS manager_name,
              ${hasGenitive ? 'u.name_genitive' : 'NULL'} AS manager_name_genitive,
              ${hasBasis ? 'u.signing_basis' : 'NULL'} AS manager_signing_basis
       FROM customers c
       LEFT JOIN users u ON u.id = c.manager_user_id
       WHERE c.id = ?`,
      [id]
    )
    if (!row) return null
    const c = this.mapRowToCustomer(row)
    const withStats = await this.attachLastOrderStats([c])
    return withStats[0]
  }

  private static async assertManagerUser(userId: number): Promise<void> {
    const db = await getDb()
    const row = await db.get('SELECT id FROM users WHERE id = ?', [userId])
    if (!row) throw new Error('Менеджер не найден')
  }

  /**
   * Создать нового клиента
   */
  static async createCustomer(data: {
    type: 'individual' | 'legal'
    first_name?: string
    last_name?: string
    middle_name?: string
    company_name?: string
    legal_name?: string
    tax_id?: string
    bank_details?: string
    authorized_person?: string
    signer_position?: string
    signer_position_genitive?: string
    signer_name?: string
    signer_name_genitive?: string
    authority_basis?: string
    manager_user_id?: number | null
    legal_group_id?: number | null
    phone?: string
    email?: string
    address?: string
    notes?: string
    discount_percent?: number | null
    /** По умолчанию crm (ручное создание в CRM) */
    source?: string
    /** По умолчанию рассылки разрешены, пока клиент не отказался */
    marketing_opt_in?: 0 | 1
  }): Promise<Customer> {
    const db = await getDb()
    const now = new Date().toISOString()

    // Валидация в зависимости от типа
    if (data.type === 'individual') {
      if (!data.first_name && !data.last_name) {
        throw new Error('Для физ. лица необходимо указать имя или фамилию')
      }
    } else if (data.type === 'legal') {
      if (!data.company_name) {
        throw new Error('Для юр. лица необходимо указать название компании')
      }
    }

    const src = normalizeCustomerSource(data.source)
    let marketingOptIn: 0 | 1 = data.marketing_opt_in === 0 ? 0 : 1
    if (data.marketing_opt_in === undefined && data.email) {
      const storedConsent = await readEmailConsent(data.email)
      if (storedConsent === false) marketingOptIn = 0
    }
    const unsubToken = randomBytes(24).toString('hex')
    const managerUserId = data.type === 'legal' && data.manager_user_id ? data.manager_user_id : null
    if (managerUserId) await this.assertManagerUser(managerUserId)
    const hasLegalGroupCol = await hasColumn('customers', 'legal_group_id').catch(() => false)
    const legalGroupId = data.type === 'legal' && data.legal_group_id ? Number(data.legal_group_id) : null
    const hasDiscountCol = await hasColumn('customers', 'discount_percent').catch(() => false)
    const discountPercent = normalizeCustomerDiscountPercent(data.discount_percent)
    const normalizedNotes = data.notes !== undefined ? (String(data.notes ?? '').trim() || null) : null
    const insertCols = [
      'type', 'first_name', 'last_name', 'middle_name',
      'company_name', 'legal_name', 'tax_id',
      'bank_details', 'authorized_person',
      'signer_position', 'signer_position_genitive', 'signer_name', 'signer_name_genitive', 'authority_basis',
      'manager_user_id',
      ...(hasLegalGroupCol ? ['legal_group_id'] : []),
      ...(hasDiscountCol ? ['discount_percent'] : []),
      'phone', 'email', 'address', 'notes',
      'source',
      'marketing_opt_in', 'unsubscribe_token',
      'created_at', 'updated_at',
    ]
    const insertVals = [
      data.type,
      data.first_name || null,
      data.last_name || null,
      data.middle_name || null,
      data.company_name || null,
      data.legal_name || null,
      data.tax_id || null,
      data.bank_details || null,
      data.authorized_person || null,
      data.signer_position || null,
      data.signer_position_genitive || null,
      data.signer_name || null,
      data.signer_name_genitive || null,
      data.authority_basis || null,
      managerUserId,
      ...(hasLegalGroupCol ? [legalGroupId] : []),
      ...(hasDiscountCol ? [discountPercent] : []),
      data.phone || null,
      data.email || null,
      data.address || null,
      normalizedNotes,
      src,
      marketingOptIn,
      unsubToken,
      now,
      now,
    ]
    const result = await db.run(
      `INSERT INTO customers (${insertCols.join(', ')}) VALUES (${insertCols.map(() => '?').join(', ')})`,
      insertVals
    )

    const id = (result as any).lastID
    const customer = await this.getCustomerById(id)
    if (!customer) {
      throw new Error('Не удалось создать клиента')
    }
    this.invalidateCustomersCache();
    return customer
  }

  /**
   * Обновить клиента
   */
  static async updateCustomer(
    id: number,
    data: {
      type?: 'individual' | 'legal'
      first_name?: string
      last_name?: string
      middle_name?: string
      company_name?: string
      legal_name?: string
      tax_id?: string
      bank_details?: string
      authorized_person?: string
      signer_position?: string
      signer_position_genitive?: string
      signer_name?: string
      signer_name_genitive?: string
      authority_basis?: string
      manager_user_id?: number | null
      legal_group_id?: number | null
      phone?: string
      email?: string
      address?: string
      notes?: string
      discount_percent?: number | null
      marketing_opt_in?: 0 | 1
    }
  ): Promise<Customer> {
    const db = await getDb()
    const now = new Date().toISOString()

    // Проверяем существование клиента
    const existing = await this.getCustomerById(id)
    if (!existing) {
      throw new Error('Клиент не найден')
    }

    // Валидация в зависимости от типа
    const finalType = data.type || existing.type
    if (finalType === 'individual') {
      const firstName = data.first_name !== undefined ? data.first_name : existing.first_name
      const lastName = data.last_name !== undefined ? data.last_name : existing.last_name
      if (!firstName && !lastName) {
        throw new Error('Для физ. лица необходимо указать имя или фамилию')
      }
    } else if (finalType === 'legal') {
      const companyName = data.company_name !== undefined ? data.company_name : existing.company_name
      if (!companyName) {
        throw new Error('Для юр. лица необходимо указать название компании')
      }
    }

    let managerUserId: number | null = existing.manager_user_id ?? null
    if (finalType !== 'legal') {
      managerUserId = null
    } else if (data.manager_user_id !== undefined) {
      managerUserId = data.manager_user_id
    }
    if (managerUserId && managerUserId !== existing.manager_user_id) {
      await this.assertManagerUser(managerUserId)
    }

    const mOptIn =
      data.marketing_opt_in !== undefined ? data.marketing_opt_in : (existing as Customer).marketing_opt_in ?? 1
    const unsubscribedAt =
      mOptIn === 1
        ? null
        : (existing as Customer).email_unsubscribed_at || now

    const hasLegalGroupCol = await hasColumn('customers', 'legal_group_id').catch(() => false)
    let legalGroupId: number | null = existing.legal_group_id ?? null
    if (finalType !== 'legal') {
      legalGroupId = null
    } else if (data.legal_group_id !== undefined) {
      legalGroupId = data.legal_group_id ? Number(data.legal_group_id) : null
    }

    const hasDiscountCol = await hasColumn('customers', 'discount_percent').catch(() => false)
    const discountPercent =
      data.discount_percent !== undefined
        ? normalizeCustomerDiscountPercent(data.discount_percent)
        : (existing.discount_percent ?? 0)
    const nextNotes =
      data.notes !== undefined
        ? (String(data.notes ?? '').trim() || null)
        : existing.notes

    await db.run(
      `UPDATE customers SET
        type = ?,
        first_name = ?,
        last_name = ?,
        middle_name = ?,
        company_name = ?,
        legal_name = ?,
        tax_id = ?,
        bank_details = ?,
        authorized_person = ?,
        signer_position = ?,
        signer_position_genitive = ?,
        signer_name = ?,
        signer_name_genitive = ?,
        authority_basis = ?,
        manager_user_id = ?,
        ${hasLegalGroupCol ? 'legal_group_id = ?,' : ''}
        ${hasDiscountCol ? 'discount_percent = ?,' : ''}
        phone = ?,
        email = ?,
        address = ?,
        notes = ?,
        marketing_opt_in = ?,
        email_unsubscribed_at = ?,
        updated_at = ?
      WHERE id = ?`,
      [
        finalType,
        data.first_name !== undefined ? data.first_name : existing.first_name,
        data.last_name !== undefined ? data.last_name : existing.last_name,
        data.middle_name !== undefined ? data.middle_name : existing.middle_name,
        data.company_name !== undefined ? data.company_name : existing.company_name,
        data.legal_name !== undefined ? data.legal_name : existing.legal_name,
        data.tax_id !== undefined ? data.tax_id : existing.tax_id,
        data.bank_details !== undefined ? data.bank_details : existing.bank_details,
        data.authorized_person !== undefined ? data.authorized_person : existing.authorized_person,
        data.signer_position !== undefined ? data.signer_position : existing.signer_position,
        data.signer_position_genitive !== undefined ? data.signer_position_genitive : existing.signer_position_genitive,
        data.signer_name !== undefined ? data.signer_name : existing.signer_name,
        data.signer_name_genitive !== undefined ? data.signer_name_genitive : existing.signer_name_genitive,
        data.authority_basis !== undefined ? data.authority_basis : existing.authority_basis,
        managerUserId,
        ...(hasLegalGroupCol ? [legalGroupId] : []),
        ...(hasDiscountCol ? [discountPercent] : []),
        data.phone !== undefined ? data.phone : existing.phone,
        data.email !== undefined ? data.email : existing.email,
        data.address !== undefined ? data.address : existing.address,
        nextNotes,
        mOptIn,
        unsubscribedAt,
        now,
        id
      ]
    )

    const updated = await this.getCustomerById(id)
    if (!updated) {
      throw new Error('Не удалось обновить клиента')
    }
    this.invalidateCustomersCache();
    return updated
  }

  /**
   * Удалить клиента
   */
  static async deleteCustomer(id: number): Promise<void> {
    const db = await getDb()

    // Проверяем, используется ли клиент в заказах
    const ordersWithCustomer = await db.get(
      'SELECT COUNT(*) as count FROM orders WHERE customer_id = ?',
      [id]
    ) as { count: number }

    if (ordersWithCustomer.count > 0) {
      throw new Error('Нельзя удалить клиента, так как он привязан к заказам')
    }

    const result = await db.run('DELETE FROM customers WHERE id = ?', [id])
    if ((result as any).changes === 0) {
      throw new Error('Клиент не найден')
    }
    this.invalidateCustomersCache();
  }

  /**
   * Получить полное имя клиента (для отображения)
   */
  static getCustomerDisplayName(customer: Customer): string {
    if (customer.type === 'legal') {
      return customer.company_name || customer.legal_name || 'Без названия'
    } else {
      const parts = [
        customer.last_name,
        customer.first_name,
        customer.middle_name
      ].filter(Boolean)
      return parts.length > 0 ? parts.join(' ') : 'Без имени'
    }
  }

  /**
   * Маппинг строки БД в объект Customer
   */
  private static mapRowToCustomer(row: any): Customer {
    return {
      id: row.id,
      type: row.type,
      first_name: row.first_name || undefined,
      last_name: row.last_name || undefined,
      middle_name: row.middle_name || undefined,
      company_name: row.company_name || undefined,
      legal_name: row.legal_name || undefined,
      tax_id: row.tax_id || undefined,
      bank_details: row.bank_details || undefined,
      authorized_person: row.authorized_person || undefined,
      signer_position: row.signer_position || undefined,
      signer_position_genitive: row.signer_position_genitive || undefined,
      signer_name: row.signer_name || undefined,
      signer_name_genitive: row.signer_name_genitive || undefined,
      authority_basis: row.authority_basis || undefined,
      manager_user_id: Number(row.manager_user_id) > 0 ? Number(row.manager_user_id) : null,
      legal_group_id: Number(row.legal_group_id) > 0 ? Number(row.legal_group_id) : null,
      manager_name: row.manager_name || undefined,
      manager_name_genitive: row.manager_name_genitive || undefined,
      manager_signing_basis: row.manager_signing_basis || undefined,
      phone: row.phone || undefined,
      email: row.email || undefined,
      address: row.address || undefined,
      notes: row.notes || undefined,
      discount_percent: Number(row.discount_percent) > 0 ? Number(row.discount_percent) : 0,
      source: normalizeCustomerSource(row.source),
      marketing_opt_in: row.marketing_opt_in == null ? 1 : Number(row.marketing_opt_in),
      email_unsubscribed_at: row.email_unsubscribed_at ?? null,
      unsubscribe_token: row.unsubscribe_token || undefined,
      created_at: row.created_at,
      updated_at: row.updated_at
    }
  }
}
