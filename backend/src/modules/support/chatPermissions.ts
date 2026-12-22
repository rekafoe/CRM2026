function parseAllowedRoles(envKey: string): Set<string> {
  const raw = String(process.env[envKey] || '').trim()
  const roles = new Set<string>(['admin'])
  if (!raw) return roles
  for (const part of raw.split(',')) {
    const role = part.trim().toLowerCase()
    if (role && role !== 'viewer') roles.add(role)
  }
  return roles
}

/**
 * Доступ к Telegram-чатам (по умолчанию только admin;
 * расширяется через env TELEGRAM_CHAT_ALLOWED_ROLES=admin,manager).
 */
export function canAccessTelegramChats(role?: string | null): boolean {
  if (!role) return false
  return parseAllowedRoles('TELEGRAM_CHAT_ALLOWED_ROLES').has(role.trim().toLowerCase())
}

/**
 * Доступ к генерации AI-черновиков в чатах (по умолчанию только admin;
 * расширяется через env AI_DRAFT_ALLOWED_ROLES=admin,manager).
 */
export function canUseAiDraft(role?: string | null): boolean {
  if (!role) return false
  return parseAllowedRoles('AI_DRAFT_ALLOWED_ROLES').has(role.trim().toLowerCase())
}
