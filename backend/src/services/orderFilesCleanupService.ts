/**
 * Автоматическая очистка файлов клиентов (order_files).
 * Удаляет файлы старше 1.5 недели (10.5 дней).
 */

import path from 'path'
import fs from 'fs'
import { getDb } from '../config/database'
import { orderFilesDir, uploadsDir } from '../config/upload'
import { logger } from '../utils/logger'

/** 1.5 недели в часах для SQLite datetime */
const RETENTION_HOURS = 10.5 * 24 // 252 часа

let cleanupInterval: NodeJS.Timeout | null = null

export interface OrderFilesCleanupConfig {
  enabled: boolean
  /** Интервал запуска в миллисекундах (по умолчанию 24 часа) */
  intervalMs: number
}

async function isFilenameStillReferenced(
  db: Awaited<ReturnType<typeof getDb>>,
  filename: string,
  excludeOrderFileId: number,
): Promise<boolean> {
  const otherOrderRef = await db.get<{ cnt: number }>(
    'SELECT COUNT(*) AS cnt FROM order_files WHERE filename = ? AND id != ?',
    [filename, excludeOrderFileId],
  )
  if (Number(otherOrderRef?.cnt ?? 0) > 0) return true

  try {
    const draftRef = await db.get<{ cnt: number }>(
      'SELECT COUNT(*) AS cnt FROM editor_draft_files WHERE filename = ? OR thumbFilename = ?',
      [filename, filename],
    )
    if (Number(draftRef?.cnt ?? 0) > 0) return true
  } catch {
    // Таблица editor_draft_files может отсутствовать в старых/тестовых БД.
  }

  try {
    const projectRef = await db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM customer_projects
       WHERE datetime(expires_at) > datetime('now')
         AND design_state_json LIKE ?`,
      [`%${filename}%`],
    )
    if (Number(projectRef?.cnt ?? 0) > 0) return true
  } catch {
    // Таблица customer_projects может отсутствовать в старых/тестовых БД.
  }

  return false
}

/**
 * Удаляет файлы клиентов старше 1.5 недели только для завершённых/отменённых заказов
 * и не трогает файлы, которые разделяются с активными черновиками или проектами ЛК.
 * @returns { deletedFiles: number, deletedRecords: number }
 */
export async function cleanupOldOrderFiles(): Promise<{ deletedFiles: number; deletedRecords: number }> {
  const db = await getDb()
  // SQLite: datetime('now', '-252 hours') = 10.5 дней назад
  const rows = await db.all<{ id: number; orderId: number; filename: string }>(
    `SELECT f.id, f.orderId, f.filename
     FROM order_files f
     LEFT JOIN orders o ON o.id = f.orderId
     LEFT JOIN order_statuses s ON s.id = o.status
     WHERE datetime(f.uploadedAt) < datetime('now', '-${RETENTION_HOURS} hours')
       AND (
         o.id IS NULL
         OR CAST(COALESCE(o.status, -1) AS INTEGER) = 7
         OR s.code IN ('completed', 'cancelled')
         OR s.name IN ('Завершён', 'Отменён')
       )`
  )

  const rowsArray = Array.isArray(rows) ? rows : []
  let deletedFiles = 0
  let deletedRecords = 0

  for (const row of rowsArray) {
    const filename = String(row.filename)
    const shared = await isFilenameStillReferenced(db, filename, row.id)
    if (!shared) {
      const candidates = [path.join(orderFilesDir, filename), path.join(uploadsDir, filename)]
      for (const filePath of candidates) {
        if (fs.existsSync(filePath)) {
          try {
            fs.unlinkSync(filePath)
            deletedFiles++
          } catch (err: any) {
            logger.warn('OrderFilesCleanup: не удалось удалить файл', { path: filePath, error: err?.message })
          }
          break
        }
      }
    }
    try {
      await db.run('DELETE FROM order_files WHERE id = ? AND orderId = ?', row.id, row.orderId)
      deletedRecords++
    } catch (err: any) {
      logger.warn('OrderFilesCleanup: не удалось удалить запись', { id: row.id, error: err?.message })
    }
  }

  if (deletedRecords > 0) {
    logger.info('OrderFilesCleanup: удалено файлов клиентов', {
      deletedFiles,
      deletedRecords,
    })
  }

  return { deletedFiles, deletedRecords }
}

/**
 * Запускает периодическую очистку.
 */
export function startOrderFilesCleanup(config: OrderFilesCleanupConfig): void {
  if (!config.enabled) {
    logger.info('OrderFilesCleanup: отключён')
    return
  }

  const run = () => {
    cleanupOldOrderFiles().catch((err) => {
      logger.error('OrderFilesCleanup: ошибка', { error: err?.message })
    })
  }

  run()
  cleanupInterval = setInterval(run, config.intervalMs)
  logger.info('OrderFilesCleanup: включён', {
    intervalHours: config.intervalMs / (60 * 60 * 1000),
    retentionDays: RETENTION_HOURS / 24,
  })
}

/**
 * Останавливает периодическую очистку.
 */
export function stopOrderFilesCleanup(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval)
    cleanupInterval = null
    logger.info('OrderFilesCleanup: остановлен')
  }
}
