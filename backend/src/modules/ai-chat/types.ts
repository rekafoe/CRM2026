export type AiChatRole = 'user' | 'assistant'

export interface AiChatToolTrace {
  name: string
  args: Record<string, unknown>
  ok: boolean
  summary?: string
}

export interface AiChatGenerationProgress {
  step: string
  startedAt: string
}

export interface AiChatSession {
  id: number
  userId: number
  userName?: string
  isOwn?: boolean
  title: string
  model: string
  createdAt: string
  updatedAt: string
  messageCount?: number
  isGenerating?: boolean
}

export interface AiChatMessage {
  id: number
  sessionId: number
  role: AiChatRole
  content: string
  toolCalls: AiChatToolTrace[]
  model: string | null
  createdAt: string
}

export interface AiChatStatus {
  configured: boolean
  model: string
  thinkingLevel: string
  isAdmin?: boolean
}

export interface AiChatActor {
  id: number
  role: string
  name: string
}

export type AiClientChannel = 'instagram' | 'telegram' | 'web'

export interface AiClientDraftAttachment {
  mimeType: string
  data: string
}

export interface AiClientDraftMessage {
  role: 'client' | 'operator'
  text: string
  attachments?: AiClientDraftAttachment[]
}

export interface AiClientDraftWarning {
  code: 'unverified_price' | 'unauthorized_discount' | 'internal_leak' | 'policy_violation'
  severity: 'high' | 'medium'
  message: string
}

export interface AiClientDraftResult {
  reply: string
  toolCalls: AiChatToolTrace[]
  model: string
  warnings?: AiClientDraftWarning[]
}
