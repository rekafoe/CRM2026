import path from 'path'
import fs from 'fs'
import os from 'os'
import { getDb } from '../config/database'
import { recoverStaleProcessingJobs, processEditorProductionJobBatch } from '../services/editorProductionJobService'
import { cleanupOldOrderFiles } from '../services/orderFilesCleanupService'
import { orderFilesDir } from '../config/upload'

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}))

describe('editorProductionJobService hardening', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('requeues transient job failures instead of marking failed permanently when attempts < 5', async () => {
    const run = jest.fn(async (_sql: string, _params?: unknown[]) => {
      return { changes: 1 }
    })
    const db = {
      all: jest.fn().mockResolvedValue([
        { id: 77, order_id: 1, order_item_id: 2, job_type: 'production_pdf', attempts: 0 },
      ]),
      get: jest.fn().mockResolvedValue(null),
      run,
    }
    ;(getDb as jest.Mock).mockResolvedValue(db)

    await processEditorProductionJobBatch(3)

    const updateCalls = run.mock.calls.map(([sql, params]) => ({ sql: String(sql), params }))
    expect(updateCalls[0].sql).toContain("WHERE id = ? AND status = 'pending' AND attempts < ?")
    const retryUpdate = updateCalls.find((c) => c.sql.includes('SET status = ?'))
    expect(retryUpdate?.params?.[0]).toBe('pending')
  })

  it('marks exhausted jobs failed permanently when attempts reaches 5', async () => {
    const run = jest.fn(async (_sql: string, _params?: unknown[]) => ({ changes: 1 }))
    const db = {
      all: jest.fn().mockResolvedValue([
        { id: 88, order_id: 1, order_item_id: 2, job_type: 'production_pdf', attempts: 4 },
      ]),
      get: jest.fn().mockResolvedValue(null),
      run,
    }
    ;(getDb as jest.Mock).mockResolvedValue(db)

    await processEditorProductionJobBatch(3)

    const finalUpdate = run.mock.calls
      .map(([sql, params]) => ({ sql: String(sql), params }))
      .find((c) => c.sql.includes('SET status = ?'))
    expect(finalUpdate?.params?.[0]).toBe('failed')
  })

  it('recovers stale processing jobs', async () => {
    const run = jest.fn()
      .mockResolvedValueOnce({ changes: 2 })
      .mockResolvedValueOnce({ changes: 1 })
    ;(getDb as jest.Mock).mockResolvedValue({ run })

    const res = await recoverStaleProcessingJobs()
    expect(res).toEqual({ recovered: 2, failed: 1 })
  })
})

describe('orderFilesCleanupService ref-count protection', () => {
  it('does not unlink file on disk if referenced by editor_draft_files or customer_projects', async () => {
    fs.mkdirSync(orderFilesDir, { recursive: true })
    const tmpName = `test-shared-${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`
    const tmpPath = path.join(orderFilesDir, tmpName)
    fs.writeFileSync(tmpPath, Buffer.from('abc'))

    try {
      const db = {
        all: jest.fn().mockResolvedValue([{ id: 10, orderId: 5, filename: tmpName }]),
        get: jest.fn(async (sql: string) => {
          if (sql.includes('editor_draft_files')) return { cnt: 1 }
          return { cnt: 0 }
        }),
        run: jest.fn().mockResolvedValue({ changes: 1 }),
      }
      ;(getDb as jest.Mock).mockResolvedValue(db)

      const res = await cleanupOldOrderFiles()
      expect(res.deletedFiles).toBe(0)
      expect(res.deletedRecords).toBe(1)
      expect(fs.existsSync(tmpPath)).toBe(true)
    } finally {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath)
      void os
    }
  })
})
