import { getDb } from '../config/database'
import {
  analyzeDesignStatePreflight,
  buildLayoutReviewPath,
} from './editorDesignPreflight'
import { getEditorDraft, type EditorDraftRow } from './publicEditorDraftService'
import { readEditorDraftMode, readOrderItemPagesParam } from '../utils/multipagePagesConsistency'
import { copyEditorDraftFilesToOrderItem } from './editorDraftFileCopy'

type FabricPage = { fabricJSON?: unknown }

function parseItemParams(params: Record<string, unknown>): Record<string, unknown> {
  return params ?? {}
}

function parseDesignState(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function readProductionDesignState(payload: Record<string, unknown>): Record<string, unknown> | null {
  return parseDesignState(payload.productionDesignState) ?? parseDesignState(payload.designState)
}

function normalizeStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
}

function isMeaningfulSouvenirObject(raw: unknown): boolean {
  const obj = asRecord(raw)
  if (!obj) return false
  if (obj.visible === false || obj.excludeFromExport === true) return false
  if (
    obj.isBackground === true
    || obj.id === 'page-background'
    || obj.syntheticTemplatePreviewBackground === true
  ) {
    return false
  }
  if (obj.isPhotoField === true && obj.photoFieldFilled !== true) return false
  return true
}

function deriveUsedPrintAreaIdsFromPages(state: Record<string, unknown> | null): string[] {
  const pages = Array.isArray(state?.pages) ? state.pages : []
  const used: string[] = []
  for (const rawPage of pages) {
    const page = asRecord(rawPage)
    const printAreaId = typeof page?.printAreaId === 'string' ? page.printAreaId.trim() : ''
    if (!printAreaId) continue
    const fabricJSON = asRecord(page?.fabricJSON)
    const objects = Array.isArray(fabricJSON?.objects) ? fabricJSON.objects : []
    if (objects.some(isMeaningfulSouvenirObject)) {
      used.push(printAreaId)
    }
  }
  return used
}

export function readSouvenirDraftMeta(
  payload: Record<string, unknown>,
  existingParams?: Record<string, unknown>,
): Record<string, unknown> {
  const state = readProductionDesignState(payload)
  const editorKind = state?.editorKind ?? payload.editorKind ?? existingParams?.editorKind
  if (editorKind !== 'souvenir_3d') return {}

  const draftUsed = normalizeStringArray(state?.usedPrintAreaIds ?? payload.usedPrintAreaIds)
  const derivedUsed = draftUsed.length > 0 ? [] : deriveUsedPrintAreaIdsFromPages(state)
  const existingUsed = normalizeStringArray(existingParams?.usedPrintAreaIds)
  const usedPrintAreaIds = draftUsed.length > 0
    ? draftUsed
    : derivedUsed.length > 0
      ? derivedUsed
      : existingUsed

  const result: Record<string, unknown> = { editorKind: 'souvenir_3d' }
  const activePrintAreaId = state?.activePrintAreaId ?? payload.activePrintAreaId
  if (activePrintAreaId !== undefined) {
    result.activePrintAreaId = activePrintAreaId
  }
  if (usedPrintAreaIds.length > 0) {
    result.usedPrintAreaIds = usedPrintAreaIds
  }
  if (payload.printAreas !== undefined) {
    result.printAreas = payload.printAreas
  }
  return result
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function walkFabricLikeTree(value: unknown, visit: (obj: Record<string, unknown>) => void): void {
  const obj = asRecord(value)
  if (!obj) return
  visit(obj)
  const keys = ['objects', '_objects', 'clipPath']
  for (const key of keys) {
    const child = obj[key]
    if (Array.isArray(child)) {
      for (const node of child) walkFabricLikeTree(node, visit)
      continue
    }
    walkFabricLikeTree(child, visit)
  }
}

function extractDraftFileIdFromSrc(src: string): number | null {
  const raw = src.trim()
  if (!raw) return null
  const parsePath = (pathname: string): number | null => {
    const match = pathname.match(/\/drafts\/[^/]+\/files\/(\d+)\/content$/i)
    if (!match?.[1]) return null
    const fileId = Number(match[1])
    return Number.isFinite(fileId) ? fileId : null
  }
  try {
    const parsed = new URL(raw, 'https://draft.local')
    return parsePath(parsed.pathname)
  } catch {
    return parsePath(raw)
  }
}

function normalizeDesignStateDraftImageUrls(
  designState: unknown,
  fileNameByDraftFileId: Map<number, string>,
): void {
  const state = parseDesignState(designState)
  if (!state) return
  const pages = Array.isArray(state.pages) ? state.pages : []
  for (const page of pages) {
    const pageRec = asRecord(page)
    if (!pageRec) continue
    const fabricRoot = asRecord(pageRec.fabricJSON) ?? pageRec
    walkFabricLikeTree(fabricRoot, (obj) => {
      const src = typeof obj.src === 'string' ? obj.src : null
      if (!src) return
      const fileId = extractDraftFileIdFromSrc(src)
      if (fileId == null) return
      const fileName = fileNameByDraftFileId.get(fileId)
      if (!fileName) return
      obj.src = fileName
    })
  }
}

function mergeDesignStates(states: Array<Record<string, unknown>>): Record<string, unknown> | null {
  if (states.length === 0) return null
  const base = { ...states[0] }
  const pages: FabricPage[] = []
  for (const state of states) {
    const statePages = Array.isArray(state.pages) ? state.pages : []
    for (const page of statePages) {
      if (page && typeof page === 'object') pages.push(page as FabricPage)
    }
  }
  base.pages = pages
  base.pageCount = pages.length
  return base
}

export type EditorLayoutSlot = {
  editorDraftToken?: string
  label?: string
}

export type EditorLayoutGroup = {
  groupKey?: string
  slots: EditorLayoutSlot[]
}

function readEditorLayoutGroup(params: Record<string, unknown>): EditorLayoutGroup | null {
  const raw = params.editorLayoutGroup
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const slots = (raw as EditorLayoutGroup).slots
  if (!Array.isArray(slots) || slots.length === 0) return null
  return raw as EditorLayoutGroup
}

async function loadDraftForToken(token: string, positionLabel: string): Promise<{
  draft: EditorDraftRow & { payloadParsed: Record<string, unknown> }
  designState: Record<string, unknown> | null
}> {
  const draft = await getEditorDraft(token)
  if (!draft) throw new Error(`Editor draft не найден для позиции ${positionLabel}`)
  if (draft.status !== 'draft') throw new Error(`Editor draft уже использован для позиции ${positionLabel}`)
  const payload = draft.payloadParsed
  if (!payload.designState && !payload.productionDesignState && !payload.photoBatch) {
    throw new Error(`Editor draft пустой для позиции ${positionLabel}`)
  }
  const productionState = readProductionDesignState(payload)
  return {
    draft,
    designState: productionState,
  }
}

function enrichParamsWithPreflight(
  params: Record<string, unknown>,
  designState: unknown,
  orderItemIdPlaceholder?: number,
): Record<string, unknown> {
  const preflight = designState
    ? analyzeDesignStatePreflight(designState, {
      editorDraftMode: readEditorDraftMode(params),
      orderPages: readOrderItemPagesParam(params),
    })
    : null
  if (!preflight) return params
  const reviewPath = orderItemIdPlaceholder != null
    ? buildLayoutReviewPath(orderItemIdPlaceholder)
    : 'order-pool:item:pending'
  const layoutIssues = [...preflight.issues]

  return {
    ...params,
    layoutIncomplete: preflight.hasBlockingIssues,
    layoutIssues,
    layoutPreflight: {
      photoReady: preflight?.photoReady ?? 0,
      photoTotal: preflight?.photoTotal ?? 0,
      textReady: preflight?.textReady ?? 0,
      textTotal: preflight?.textTotal ?? 0,
    },
    layoutReviewPath: reviewPath,
  }
}

function readClientRenderedCopyOptions(
  params: Record<string, unknown>,
  tokenCount: number,
): { allowedDraftFileIds?: Set<number>; maxPageCount?: number } {
  if (params.productionRenderSource !== 'client_png') return {}
  const manifest = params.clientRenderedPages
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return {}
  const record = manifest as Record<string, unknown>
  if (record.source !== 'client_png') return {}
  const pageCount = Math.floor(Number(record.pageCount))
  if (tokenCount === 1 && Array.isArray(record.pages) && record.pages.length > 0) {
    const allowedDraftFileIds = new Set<number>()
    for (const rawEntry of record.pages) {
      if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue
      const fid = Number((rawEntry as Record<string, unknown>).draftFileId)
      if (Number.isFinite(fid) && fid > 0) allowedDraftFileIds.add(Math.floor(fid))
    }
    if (allowedDraftFileIds.size > 0) {
      return { allowedDraftFileIds, maxPageCount: pageCount > 0 ? pageCount : undefined }
    }
  }
  if (tokenCount === 1 && Number.isFinite(pageCount) && pageCount > 0) {
    return { maxPageCount: pageCount }
  }
  return {}
}

function raiseClientRenderedPageCount(params: Record<string, unknown>, copiedProductionPages: number): void {
  if (!(copiedProductionPages > 0)) return
  if (params.productionRenderSource !== 'client_png') return
  const manifest = params.clientRenderedPages
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) return
  const record = manifest as Record<string, unknown>
  if (record.source !== 'client_png') return
  const current = Math.floor(Number(record.pageCount))
  // Не завышаем pageCount выше явного значения из manifest (защита от старых client-render-page-*).
  if (!Number.isFinite(current) || current <= 0) {
    record.pageCount = copiedProductionPages
  }
}

export type PreparedEditorDraftItem = { index: number; tokens: string[] }

export async function prepareWebsiteItemsWithEditorDrafts<
  T extends { params: Record<string, unknown> }
>(items: T[]): Promise<{ items: T[]; editorDraftItems: PreparedEditorDraftItem[] }> {
  const editorDraftItems: PreparedEditorDraftItem[] = []
  const nextItems: T[] = []
  const seenTokens = new Set<string>()
  const assertUniqueToken = (token: string, label: string) => {
    if (seenTokens.has(token)) {
      throw new Error(`Дублирующийся editorDraftToken в заказе (позиция ${label})`)
    }
    seenTokens.add(token)
  }

  for (let index = 0; index < items.length; index++) {
    const item = items[index]
    const params = parseItemParams(item.params ?? {})
    const layoutGroup = readEditorLayoutGroup(params)

    if (layoutGroup) {
      const tokens: string[] = []
      const designStates: Array<Record<string, unknown>> = []
      let primaryDraft: (EditorDraftRow & { payloadParsed: Record<string, unknown> }) | null = null

      for (let slotIndex = 0; slotIndex < layoutGroup.slots.length; slotIndex++) {
        const slot = layoutGroup.slots[slotIndex]
        const token = typeof slot.editorDraftToken === 'string' ? slot.editorDraftToken.trim() : ''
        if (!token) throw new Error(`Пустой editorDraftToken в слоте ${slotIndex + 1} позиции ${index + 1}`)
        assertUniqueToken(token, `${index + 1} слот ${slotIndex + 1}`)
        const loaded = await loadDraftForToken(token, `${index + 1} слот ${slotIndex + 1}`)
        tokens.push(token)
        if (loaded.designState) designStates.push(loaded.designState)
        if (!primaryDraft) primaryDraft = loaded.draft
      }

      const mergedDesignState = mergeDesignStates(designStates)
      const mergedParams = enrichParamsWithPreflight({
        ...params,
        editorLayoutGroup: layoutGroup,
        editorDraftTokens: tokens,
        editorDraftToken: tokens[0],
        designTemplateId: primaryDraft?.design_template_id ?? params.designTemplateId,
        designState: mergedDesignState ?? undefined,
        photoBatch: primaryDraft?.payloadParsed.photoBatch,
        selectedEditorParams: primaryDraft?.payloadParsed.selectedParams,
        editorDraftMode: primaryDraft?.mode ?? 'single',
        ...(primaryDraft ? readSouvenirDraftMeta(primaryDraft.payloadParsed, params) : {}),
      }, mergedDesignState)

      nextItems.push({ ...item, params: mergedParams })
      editorDraftItems.push({ index, tokens })
      continue
    }

    const token = typeof params.editorDraftToken === 'string' ? params.editorDraftToken.trim() : ''
    if (!token) {
      nextItems.push(item)
      continue
    }

    assertUniqueToken(token, String(index + 1))
    const loaded = await loadDraftForToken(token, String(index + 1))
    const payload = loaded.draft.payloadParsed
    const itemParams = enrichParamsWithPreflight({
      ...params,
      editorDraftToken: token,
      designTemplateId: loaded.draft.design_template_id ?? undefined,
      designState: readProductionDesignState(payload),
      photoBatch: payload.photoBatch,
      selectedEditorParams: payload.selectedParams,
      editorDraftMode: loaded.draft.mode,
      ...readSouvenirDraftMeta(payload, params),
    }, readProductionDesignState(payload))

    nextItems.push({ ...item, params: itemParams })
    editorDraftItems.push({ index, tokens: [token] })
  }

  return { items: nextItems, editorDraftItems }
}

export async function collectEditorDraftItemsFromOrder(
  orderId: number,
): Promise<PreparedEditorDraftItem[]> {
  const db = await getDb()
  const rows = await db.all<Array<{ id: number; params: string | null }>>(
    'SELECT id, params FROM items WHERE orderId = ? ORDER BY id ASC',
    [orderId],
  )
  const items: PreparedEditorDraftItem[] = []
  rows?.forEach((row, index) => {
    if (!row.params) return
    try {
      const params = JSON.parse(row.params) as Record<string, unknown>
      const tokens: string[] = []
      if (Array.isArray(params.editorDraftTokens)) {
        for (const t of params.editorDraftTokens) {
          if (typeof t === 'string' && t.trim()) tokens.push(t.trim())
        }
      } else if (typeof params.editorDraftToken === 'string' && params.editorDraftToken.trim()) {
        tokens.push(params.editorDraftToken.trim())
      }
      if (tokens.length > 0) items.push({ index, tokens })
    } catch {
      /* skip */
    }
  })
  return items
}

export async function attachEditorDraftsToOrderItems(
  orderId: number,
  itemIds: number[],
  editorDraftItems: PreparedEditorDraftItem[],
): Promise<void> {
  if (editorDraftItems.length === 0) return
  const db = await getDb()

  for (const draftItem of editorDraftItems) {
    const orderItemId = itemIds[draftItem.index]
    if (!orderItemId) throw new Error('Не найдена позиция заказа для editor draft')
    const fileNameByDraftFileId = new Map<number, string>()
    let partOffset = 0

    const item = await db.get<{ params: string | null }>(
      'SELECT params FROM items WHERE id = ? AND orderId = ?',
      [orderItemId, orderId],
    )
    let itemParamsObj: Record<string, unknown> = {}
    if (item?.params) {
      try {
        itemParamsObj = JSON.parse(item.params) as Record<string, unknown>
      } catch {
        itemParamsObj = {}
      }
    }
    const copyOptions = readClientRenderedCopyOptions(itemParamsObj, draftItem.tokens.length)

    for (const token of draftItem.tokens) {
      const draft = await getEditorDraft(token)
      if (!draft) throw new Error('Draft не найден')
      if (draft.status !== 'draft') throw new Error('Draft уже финализирован')

      // Атомарно резервируем draft до копирования файлов (защита от параллельного double-submit).
      const claimResult = await db.run(
        `UPDATE editor_drafts
         SET status = 'finalized', order_id = ?, updated_at = datetime('now')
         WHERE token = ? AND status = 'draft'`,
        [orderId, token],
      )
      if ((claimResult.changes ?? 0) !== 1) {
        throw new Error('Draft уже финализирован другим запросом')
      }

      const copied = await copyEditorDraftFilesToOrderItem(
        draft.id,
        orderId,
        orderItemId,
        partOffset,
        copyOptions,
      )
      partOffset += copied.productionPageCount
      for (const [fileId, filename] of copied.fileNameByDraftFileId) fileNameByDraftFileId.set(fileId, filename)
    }

    if (item?.params) {
      try {
        const params = itemParamsObj
        normalizeDesignStateDraftImageUrls(params.designState, fileNameByDraftFileId)
        raiseClientRenderedPageCount(params, partOffset)
        const enriched = enrichParamsWithPreflight(params, params.designState, orderItemId)
        await db.run(
          'UPDATE items SET params = ? WHERE id = ? AND orderId = ?',
          [JSON.stringify(enriched), orderItemId, orderId],
        )
      } catch {
        /* ignore malformed params */
      }
    }
  }
}
