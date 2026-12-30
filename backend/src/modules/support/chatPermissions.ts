function isRoleAllowed(envKey: string, role?: string | null): boolean {
  const normalized = String(role || '').trim().toLowerCase()
  if (!normalized || normalized === 'viewer') return false
  if (normalized === 'admin') return true

  const raw = String(process.env[envKey] || '').trim()
  // По умолчанию открыто всем авторизованным сотрудникам CRM (кроме viewer).
  // При необходимости можно ограничить через env, например: admin,manager
  if (!raw) return true

  for (const part of raw.split(',')) {
    const allowed = part.trim().toLowerCase()
    if (allowed && allowed !== 'viewer' && allowed === normalized) {
      return true
    }
  }
  return false
}

/**
 * Доступ к Telegram-чатам.
 * По умолчанию: все авторизованные сотрудники CRM (кроме viewer).
 * Можно ограничить через env TELEGRAM_CHAT_ALLOWED_ROLES=admin,manager.
 */
export function canAccessTelegramChats(role?: string | null): boolean {
  return isRoleAllowed('TELEGRAM_CHAT_ALLOWED_ROLES', role)
}

/**
 * Доступ к Instagram-чатам.
 * По умолчанию: все авторизованные сотрудники CRM (кроме viewer).
 * Можно ограничить через env INSTAGRAM_CHAT_ALLOWED_ROLES=admin,manager.
 */
export function canAccessInstagramChats(role?: string | null): boolean {
  return isRoleAllowed('INSTAGRAM_CHAT_ALLOWED_ROLES', role)
}

/**
 * Доступ к генерации AI-черновиков в чатах (Сайт / Telegram / Instagram).
 * По умолчанию: все авторизованные сотрудники CRM (кроме viewer).
 * Можно ограничить через env AI_DRAFT_ALLOWED_ROLES=admin,manager.
 */
export function canUseAiDraft(role?: string | null): boolean {
  return isRoleAllowed('AI_DRAFT_ALLOWED_ROLES', role)
}
