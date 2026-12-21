import { Database } from 'sqlite'

type TableInfoRow = { name: string }

async function tableExists(db: Database, table: string): Promise<boolean> {
  const row = await db.get<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [table],
  )
  return Boolean(row?.name)
}

async function columnExists(db: Database, table: string, column: string): Promise<boolean> {
  if (!(await tableExists(db, table))) return false
  const rows = (await db.all<TableInfoRow[]>(`PRAGMA table_info('${table}')`)) as TableInfoRow[]
  return rows.some((row) => row.name === column)
}

/** Нормализует телефон/УНП в строку только из допустимых ASCII-цифр (без разделителей). */
function normalizeDigitsSql(expr: string): string {
  return `NULLIF(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(REPLACE(TRIM(COALESCE(${expr}, '')), ' ', ''), '-', ''), '(', ''), ')', ''), '+', ''), '.', ''), '/', ''), char(160), ''), char(9), ''), '')`
}

function suffixSql(digitsExpr: string, len: number): string {
  return `CASE WHEN ${digitsExpr} IS NULL THEN NULL WHEN length(${digitsExpr}) >= ${len} THEN substr(${digitsExpr}, -${len}) ELSE ${digitsExpr} END`
}

/**
 * Нормализованные и проиндексированные колонки для быстрого поиска заказов по телефону и УНП
 * без полного скана таблиц orders / customers с REPLACE(...).
 *
 * Триггеры держат колонки в синхронизации при любых INSERT/UPDATE.
 */
export async function up(db: Database): Promise<void> {
  if (await columnExists(db, 'orders', 'customerPhone')) {
    for (const col of ['customer_phone_digits', 'customer_phone_last9', 'customer_phone_last7']) {
      if (!(await columnExists(db, 'orders', col))) {
        await db.exec(`ALTER TABLE orders ADD COLUMN ${col} TEXT`)
      }
    }

    const orderDigits = normalizeDigitsSql('customerPhone')
    await db.exec(`
      UPDATE orders
      SET
        customer_phone_digits = ${orderDigits},
        customer_phone_last9 = ${suffixSql(orderDigits, 9)},
        customer_phone_last7 = ${suffixSql(orderDigits, 7)}
    `)

    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_orders_customer_phone_digits ON orders (customer_phone_digits)`,
    )
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_orders_customer_phone_last9 ON orders (customer_phone_last9)`,
    )
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_orders_customer_phone_last7 ON orders (customer_phone_last7)`,
    )

    const newOrderDigits = normalizeDigitsSql('NEW.customerPhone')
    await db.exec(`DROP TRIGGER IF EXISTS trg_orders_phone_digits_ai`)
    await db.exec(`
      CREATE TRIGGER trg_orders_phone_digits_ai
      AFTER INSERT ON orders
      WHEN NEW.customerPhone IS NOT NULL
      BEGIN
        UPDATE orders
        SET
          customer_phone_digits = ${newOrderDigits},
          customer_phone_last9 = ${suffixSql(newOrderDigits, 9)},
          customer_phone_last7 = ${suffixSql(newOrderDigits, 7)}
        WHERE id = NEW.id;
      END
    `)

    await db.exec(`DROP TRIGGER IF EXISTS trg_orders_phone_digits_au`)
    await db.exec(`
      CREATE TRIGGER trg_orders_phone_digits_au
      AFTER UPDATE OF customerPhone ON orders
      BEGIN
        UPDATE orders
        SET
          customer_phone_digits = ${newOrderDigits},
          customer_phone_last9 = ${suffixSql(newOrderDigits, 9)},
          customer_phone_last7 = ${suffixSql(newOrderDigits, 7)}
        WHERE id = NEW.id;
      END
    `)
  }

  if (await columnExists(db, 'customers', 'phone')) {
    for (const col of ['phone_digits', 'phone_last9', 'phone_last7']) {
      if (!(await columnExists(db, 'customers', col))) {
        await db.exec(`ALTER TABLE customers ADD COLUMN ${col} TEXT`)
      }
    }

    const custDigits = normalizeDigitsSql('phone')
    await db.exec(`
      UPDATE customers
      SET
        phone_digits = ${custDigits},
        phone_last9 = ${suffixSql(custDigits, 9)},
        phone_last7 = ${suffixSql(custDigits, 7)}
    `)

    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_customers_phone_digits ON customers (phone_digits)`,
    )
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_customers_phone_last9 ON customers (phone_last9)`,
    )
    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_customers_phone_last7 ON customers (phone_last7)`,
    )

    const newCustDigits = normalizeDigitsSql('NEW.phone')
    await db.exec(`DROP TRIGGER IF EXISTS trg_customers_phone_digits_ai`)
    await db.exec(`
      CREATE TRIGGER trg_customers_phone_digits_ai
      AFTER INSERT ON customers
      WHEN NEW.phone IS NOT NULL
      BEGIN
        UPDATE customers
        SET
          phone_digits = ${newCustDigits},
          phone_last9 = ${suffixSql(newCustDigits, 9)},
          phone_last7 = ${suffixSql(newCustDigits, 7)}
        WHERE id = NEW.id;
      END
    `)

    await db.exec(`DROP TRIGGER IF EXISTS trg_customers_phone_digits_au`)
    await db.exec(`
      CREATE TRIGGER trg_customers_phone_digits_au
      AFTER UPDATE OF phone ON customers
      BEGIN
        UPDATE customers
        SET
          phone_digits = ${newCustDigits},
          phone_last9 = ${suffixSql(newCustDigits, 9)},
          phone_last7 = ${suffixSql(newCustDigits, 7)}
        WHERE id = NEW.id;
      END
    `)
  }

  if (await columnExists(db, 'customers', 'tax_id')) {
    if (!(await columnExists(db, 'customers', 'tax_id_digits'))) {
      await db.exec(`ALTER TABLE customers ADD COLUMN tax_id_digits TEXT`)
    }

    const taxDigits = normalizeDigitsSql('tax_id')
    await db.exec(`UPDATE customers SET tax_id_digits = ${taxDigits}`)

    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_customers_tax_id_digits ON customers (tax_id_digits)`,
    )

    const newTaxDigits = normalizeDigitsSql('NEW.tax_id')
    await db.exec(`DROP TRIGGER IF EXISTS trg_customers_tax_id_digits_ai`)
    await db.exec(`
      CREATE TRIGGER trg_customers_tax_id_digits_ai
      AFTER INSERT ON customers
      WHEN NEW.tax_id IS NOT NULL
      BEGIN
        UPDATE customers
        SET tax_id_digits = ${newTaxDigits}
        WHERE id = NEW.id;
      END
    `)

    await db.exec(`DROP TRIGGER IF EXISTS trg_customers_tax_id_digits_au`)
    await db.exec(`
      CREATE TRIGGER trg_customers_tax_id_digits_au
      AFTER UPDATE OF tax_id ON customers
      BEGIN
        UPDATE customers
        SET tax_id_digits = ${newTaxDigits}
        WHERE id = NEW.id;
      END
    `)
  }
}

export async function down(db: Database): Promise<void> {
  await db.exec(`DROP TRIGGER IF EXISTS trg_orders_phone_digits_ai`)
  await db.exec(`DROP TRIGGER IF EXISTS trg_orders_phone_digits_au`)
  await db.exec(`DROP TRIGGER IF EXISTS trg_customers_phone_digits_ai`)
  await db.exec(`DROP TRIGGER IF EXISTS trg_customers_phone_digits_au`)
  await db.exec(`DROP TRIGGER IF EXISTS trg_customers_tax_id_digits_ai`)
  await db.exec(`DROP TRIGGER IF EXISTS trg_customers_tax_id_digits_au`)
  await db.exec(`DROP INDEX IF EXISTS idx_orders_customer_phone_digits`)
  await db.exec(`DROP INDEX IF EXISTS idx_orders_customer_phone_last9`)
  await db.exec(`DROP INDEX IF EXISTS idx_orders_customer_phone_last7`)
  await db.exec(`DROP INDEX IF EXISTS idx_customers_phone_digits`)
  await db.exec(`DROP INDEX IF EXISTS idx_customers_phone_last9`)
  await db.exec(`DROP INDEX IF EXISTS idx_customers_phone_last7`)
  await db.exec(`DROP INDEX IF EXISTS idx_customers_tax_id_digits`)
}
