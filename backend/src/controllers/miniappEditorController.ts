import { Request, Response } from 'express'
import type { AuthenticatedRequest } from '../middleware/auth'
import {
  createMiniappEditorDraft,
  getMiniappEditorDraft,
  listMiniappEditorDraftFiles,
  updateMiniappEditorDraft,
  uploadMiniappEditorDraftFile,
} from '../services/miniappEditorService'
import { EditorDraftRateLimitError } from '../services/publicEditorDraftService'
import { EditorDraftFileTooLargeError } from '../services/editorDraftUploadLimit'

function chatId(req: Request): string | null {
  return (req as AuthenticatedRequest).miniApp?.telegramUserId?.trim() || null
}

function sendError(res: Response, error: unknown): void {
  const code = String((error as { code?: string } | null)?.code || '')
  const status = error instanceof EditorDraftRateLimitError
    ? 429
    : error instanceof EditorDraftFileTooLargeError
      ? 413
      : code === 'MINIAPP_EDITOR_DRAFT_NOT_FOUND'
        ? 404
        : code === 'MINIAPP_EDITOR_MODE_INVALID'
          ? 400
          : 409
  res.status(status).json({
    error: error instanceof Error ? error.message : 'Не удалось сохранить макет',
    message: error instanceof Error ? error.message : 'Не удалось сохранить макет',
  })
}

export class MiniappEditorController {
  static async create(req: Request, res: Response) {
    const id = chatId(req)
    if (!id) { res.status(401).json({ error: 'Unauthorized' }); return }
    try {
      res.status(201).json(await createMiniappEditorDraft(id, req.body ?? {}))
    } catch (error) { sendError(res, error) }
  }

  static async getOne(req: Request, res: Response) {
    const id = chatId(req)
    if (!id) { res.status(401).json({ error: 'Unauthorized' }); return }
    try {
      res.json(await getMiniappEditorDraft(id, req.params.token))
    } catch (error) { sendError(res, error) }
  }

  static async update(req: Request, res: Response) {
    const id = chatId(req)
    if (!id) { res.status(401).json({ error: 'Unauthorized' }); return }
    try {
      res.json(await updateMiniappEditorDraft(id, req.params.token, req.body ?? {}))
    } catch (error) { sendError(res, error) }
  }

  static async listFiles(req: Request, res: Response) {
    const id = chatId(req)
    if (!id) { res.status(401).json({ error: 'Unauthorized' }); return }
    try {
      res.json(await listMiniappEditorDraftFiles(id, req.params.token))
    } catch (error) { sendError(res, error) }
  }

  static async uploadFile(req: Request, res: Response) {
    const id = chatId(req)
    if (!id) { res.status(401).json({ error: 'Unauthorized' }); return }
    try {
      const file = (req as Request & { file?: { buffer?: Buffer; originalname?: string; mimetype?: string } }).file
      if (!file) { res.status(400).json({ error: 'Файл не получен', message: 'Файл не получен' }); return }
      res.status(201).json(await uploadMiniappEditorDraftFile(id, req.params.token, file))
    } catch (error) { sendError(res, error) }
  }
}
