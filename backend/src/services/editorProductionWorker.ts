import { logger } from '../utils/logger'
import {
  processEditorProductionJobBatch,
  recoverStaleProcessingJobs,
} from './editorProductionJobService'

let timer: ReturnType<typeof setInterval> | null = null
let isRunning = false

export function isEditorProductionWorkerEnabled(): boolean {
  const raw = String(process.env.EDITOR_PRODUCTION_WORKER_ENABLED ?? 'true').trim().toLowerCase()
  return raw !== 'false' && raw !== '0'
}

function getIntervalMs(): number {
  const n = Number(process.env.EDITOR_PRODUCTION_WORKER_INTERVAL_MS ?? 15000)
  return Number.isFinite(n) && n >= 3000 ? n : 15000
}

async function runWorkerTick(): Promise<void> {
  if (isRunning) return
  isRunning = true
  try {
    await recoverStaleProcessingJobs()
    await processEditorProductionJobBatch(3)
  } catch (err) {
    logger.warn('Editor production worker tick failed', {
      error: err instanceof Error ? err.message : String(err),
    })
  } finally {
    isRunning = false
  }
}

export function startEditorProductionWorker(): void {
  if (timer) return
  if (!isEditorProductionWorkerEnabled()) {
    logger.info('Editor production worker disabled (EDITOR_PRODUCTION_WORKER_ENABLED=false)')
    return
  }

  const interval = getIntervalMs()
  void runWorkerTick()
  timer = setInterval(() => {
    void runWorkerTick()
  }, interval)

  logger.info('Editor production worker started', { intervalMs: interval })
}

export function stopEditorProductionWorkerForTests(): void {
  if (timer) {
    clearInterval(timer)
    timer = null
  }
  isRunning = false
}
