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

function itemSearchTextSql(typeExpr: string, paramsExpr: string, hasJson: boolean): string {
  if (!hasJson) {
    return `substr(trim(COALESCE(${typeExpr}, '')), 1, 500)`
  }
  return `substr(trim(
    COALESCE(${typeExpr}, '') || ' ' ||
    CASE WHEN json_valid(${paramsExpr}) AND json_type(${paramsExpr}) = 'object' THEN
      COALESCE(json_extract(${paramsExpr}, '$.description'), '') || ' ' ||
      COALESCE(json_extract(${paramsExpr}, '$.productName'), '') || ' ' ||
      COALESCE(json_extract(${paramsExpr}, '$.name'), '') || ' ' ||
      COALESCE(json_extract(${paramsExpr}, '$.title'), '')
    ELSE '' END
  ), 1, 500)`
}

/**
 * Компактная проиндексированная колонка items.search_text (type + description/productName/name/title)
 * для быстрого поиска заказов без чтения тяжёлых overflow-страниц items.params (designState/photoBatch).
 */
export async function up(db: Database): Promise<void> {
  if (await tableExists(db, 'items')) {
    let hasJson = false
    try {
      const check = await db.get<{ ok: number }>(`SELECT json_valid('{}') AS ok`)
      hasJson = Boolean(check?.ok)
    } catch {
      hasJson = false
    }

    if (!(await columnExists(db, 'items', 'search_text'))) {
      await db.exec(`ALTER TABLE items ADD COLUMN search_text TEXT`)
    }

    await db.exec(
      `UPDATE items SET search_text = ${itemSearchTextSql('type', 'params', hasJson)}`,
    )

    await db.exec(
      `CREATE INDEX IF NOT EXISTS idx_items_search_text_order ON items (search_text, orderId)`,
    )

    await db.exec(`DROP TRIGGER IF EXISTS trg_items_search_text_ai`)
    await db.exec(`
      CREATE TRIGGER trg_items_search_text_ai
      AFTER INSERT ON items
      BEGIN
        UPDATE items
        SET search_text = ${itemSearchTextSql('NEW.type', 'NEW.params', hasJson)}
        WHERE id = NEW.id;
      END
    `)

    await db.exec(`DROP TRIGGER IF EXISTS trg_items_search_text_au`)
    await db.exec(`
      CREATE TRIGGER trg_items_search_text_au
      AFTER UPDATE OF type, params ON items
      BEGIN
        UPDATE items
        SET search_text = ${itemSearchTextSql('NEW.type', 'NEW.params', hasJson)}
        WHERE id = NEW.id;
      END
    `)
  }

  if (await columnExists(db, 'orders', 'number')) {
    await db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_number ON orders (number)`)
  }
}

export async function down(db: Database): Promise<void> {
  await db.exec(`DROP TRIGGER IF EXISTS trg_items_search_text_ai`)
  await db.exec(`DROP TRIGGER IF EXISTS trg_items_search_text_au`)
  await db.exec(`DROP INDEX IF EXISTS idx_items_search_text_order`)
  await db.exec(`DROP INDEX IF EXISTS idx_orders_number`)
}
