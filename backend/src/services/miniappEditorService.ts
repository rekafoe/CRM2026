import { TelegramUserService } from './telegramUserService'
import {
  addEditorDraftFile,
  createEditorDraft,
  getEditorDraft,
  listEditorDraftFiles,
  updateEditorDraftPayload,
} from './publicEditorDraftService'

const MINIAPP_EDITOR_GUEST_PREFIX = 'telegram_miniapp:'
const EDITOR_MODES = new Set(['single', 'multipage', 'photo_batch', 'souvenir_3d'])

type EditorDraft = NonNullable<Awaited<ReturnType<typeof getEditorDraft>>>

function positiveNumber(value: unknown): number | undefined {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function optionalPositiveNumber(value: unknown): number | undefined {
  return value == null || value === '' ? undefined : positiveNumber(value)
}

function ownerError(): Error & { code?: string } {
  const error = new Error('Макет не найден или срок его хранения истёк') as Error & { code?: string }
  error.code = 'MINIAPP_EDITOR_DRAFT_NOT_FOUND'
  return error
}

async function ownerForChat(chatId: string) {
  const customerId = await TelegramUserService.getCrmCustomerIdByChatId(chatId)
  return {
    customerId: customerId && Number.isFinite(Number(customerId)) ? Number(customerId) : null,
    guestToken: `${MINIAPP_EDITOR_GUEST_PREFIX}${chatId}`,
  }
}

function ownsDraft(draft: EditorDraft, owner: { customerId: number | null; guestToken: string }): boolean {
  if (draft.guest_token && draft.guest_token === owner.guestToken) return true
  return owner.customerId != null && Number(draft.customer_id) === owner.customerId
}

async function ownedDraft(chatId: string, token: string) {
  const normalizedToken = String(token || '').trim()
  if (!normalizedToken || normalizedToken.length > 128) throw ownerError()
  const [draft, owner] = await Promise.all([getEditorDraft(normalizedToken), ownerForChat(chatId)])
  if (!draft || draft.status !== 'draft' || !ownsDraft(draft, owner)) throw ownerError()
  return { draft, owner }
}

export async function createMiniappEditorDraft(chatId: string, body: Record<string, unknown>) {
  const owner = await ownerForChat(chatId)
  const mode = String(body.mode || 'single')
  if (!EDITOR_MODES.has(mode)) {
    const error = new Error('Неподдерживаемый режим редактора') as Error & { code?: string }
    error.code = 'MINIAPP_EDITOR_MODE_INVALID'
    throw error
  }
  return createEditorDraft({
    designTemplateId: optionalPositiveNumber(body.designTemplateId),
    productId: optionalPositiveNumber(body.productId),
    typeId: optionalPositiveNumber(body.typeId),
    sizeId: body.sizeId != null && String(body.sizeId).trim() ? String(body.sizeId).trim() : undefined,
    mode,
    payload: body.payload && typeof body.payload === 'object' && !Array.isArray(body.payload)
      ? body.payload as Record<string, unknown>
      : {},
    customerId: owner.customerId,
    guestToken: owner.guestToken,
  })
}

export async function getMiniappEditorDraft(chatId: string, token: string) {
  return (await ownedDraft(chatId, token)).draft
}

export async function updateMiniappEditorDraft(
  chatId: string,
  token: string,
  patch: Record<string, unknown>,
) {
  const { owner } = await ownedDraft(chatId, token)
  return updateEditorDraftPayload(token, {
    ...patch,
    customerId: owner.customerId ?? undefined,
    guestToken: owner.customerId == null ? owner.guestToken : undefined,
  })
}

function publicDraftFileUrl(token: string, file: { id: number | string; thumbFilename?: string | null }) {
  const base = `/api/public-editor/drafts/${encodeURIComponent(token)}/files/${encodeURIComponent(String(file.id))}`
  return {
    ...file,
    url: `${base}/content`,
    thumbUrl: file.thumbFilename ? `${base}/thumb` : null,
  }
}

export async function listMiniappEditorDraftFiles(chatId: string, token: string) {
  await ownedDraft(chatId, token)
  const files = await listEditorDraftFiles(token)
  return files.map((file) => publicDraftFileUrl(token, file))
}

export async function uploadMiniappEditorDraftFile(
  chatId: string,
  token: string,
  file: { buffer?: Buffer; originalname?: string; mimetype?: string },
) {
  await ownedDraft(chatId, token)
  const created = await addEditorDraftFile(token, file)
  return publicDraftFileUrl(token, created)
}

function editorTokensFromParams(params: Record<string, unknown>): string[] {
  const tokens = new Set<string>()
  const add = (value: unknown) => {
    if (typeof value === 'string' && value.trim()) tokens.add(value.trim())
  }
  add(params.editorDraftToken)
  if (Array.isArray(params.editorDraftTokens)) params.editorDraftTokens.forEach(add)
  const group = params.editorLayoutGroup
  if (group && typeof group === 'object' && !Array.isArray(group)) {
    const slots = (group as { slots?: unknown }).slots
    if (Array.isArray(slots)) {
      for (const slot of slots) {
        if (slot && typeof slot === 'object' && !Array.isArray(slot)) {
          add((slot as Record<string, unknown>).editorDraftToken)
        }
      }
    }
  }
  return [...tokens]
}

export async function assertMiniappCheckoutEditorDraftsOwned(
  chatId: string,
  items: Array<{ params: Record<string, unknown> }>,
): Promise<void> {
  const tokens = new Set<string>()
  for (const item of items) {
    for (const token of editorTokensFromParams(item.params || {})) tokens.add(token)
  }
  for (const token of tokens) await ownedDraft(chatId, token)
}
