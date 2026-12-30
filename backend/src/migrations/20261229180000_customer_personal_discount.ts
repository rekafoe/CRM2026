import { Database } from 'sqlite';

type ColumnInfo = { name: string };

async function tableExists(db: Database, tableName: string): Promise<boolean> {
  const row = await db.get<{ name: string }>(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
    tableName,
  );
  return Boolean(row?.name);
}

/**
 * Персональная скидка клиента (customers.discount_percent, 0..25%).
 * Задаётся только администратором и автоматически применяется к новым заказам клиента
 * (кроме онлайн-оплаты/предоплаты с сайта, бонусов и перекрывающих скидок юрлиц).
 */
export async function up(db: Database): Promise<void> {
  if (!(await tableExists(db, 'customers'))) return;

  const cols = await db.all<ColumnInfo[]>('PRAGMA table_info(customers)');
  const colNames = new Set((cols || []).map((c) => c.name));

  if (!colNames.has('discount_percent')) {
    await db.exec('ALTER TABLE customers ADD COLUMN discount_percent REAL NOT NULL DEFAULT 0');
  }
}
