import { getDb } from '../config/database'

function hasEditorLayout(paramsRaw: string | null): boolean {
  if (!paramsRaw) return false
  try {
    const params = JSON.parse(paramsRaw) as Record<string, unknown>
    if (typeof params.editorDraftToken === 'string' && params.editorDraftToken.trim()) return true
    if (Array.isArray(params.editorDraftTokens) && params.editorDraftTokens.some((token) => typeof token === 'string' && token.trim())) return true
    const group = params.editorLayoutGroup
    if (!group || typeof group !== 'object' || Array.isArray(group)) return false
    const slots = (group as { slots?: unknown }).slots
    return Array.isArray(slots) && slots.some((slot) => {
      if (!slot || typeof slot !== 'object' || Array.isArray(slot)) return false
      const token = (slot as Record<string, unknown>).editorDraftToken
      return typeof token === 'string' && Boolean(token.trim())
    })
  } catch {
    return false
  }
}

export async function getMiniappLayoutReadiness(orderId: number): Promise<{
  itemCount: number
  readyItemCount: number
}> {
  const db = await getDb()
  const [items, files] = await Promise.all([
    db.all<Array<{ id: number; params: string | null }>>(
      'SELECT id, params FROM items WHERE orderId = ? ORDER BY id ASC',
      [orderId],
    ),
    db.all<Array<{ orderItemId: number }>>(
      'SELECT DISTINCT orderItemId FROM order_files WHERE orderId = ? AND orderItemId IS NOT NULL',
      [orderId],
    ),
  ])
  const ready = new Set<number>(files.map((file) => Number(file.orderItemId)))
  for (const item of items) {
    if (hasEditorLayout(item.params)) ready.add(Number(item.id))
  }
  return { itemCount: items.length, readyItemCount: ready.size }
}
