import { apiClient } from '../utils/api';

export interface InstagramAttachment {
  type: string;
  url: string;
  title?: string | null;
}

export interface InstagramConversation {
  id: number;
  igUserId: string;
  igAccountId: string | null;
  username: string | null;
  fullName: string | null;
  avatarUrl: string | null;
  lastMessagePreview: string;
  lastMessageAt: string;
  lastIncomingAt: string | null;
  unreadCount: number;
  status: 'open' | 'archived';
  createdAt: string;
  updatedAt: string;
  canReplyWindow: boolean;
  awaitingReply: boolean;
  waitingSince: string | null;
}

export interface InstagramMessage {
  id: number;
  conversationId: number;
  igMessageId: string | null;
  direction: 'in' | 'out';
  senderId: string | null;
  senderName: string | null;
  messageType: string;
  text: string;
  attachments: InstagramAttachment[];
  isEcho: boolean;
  sentByUserId: number | null;
  createdAt: string;
}

export interface InstagramConfigStatus {
  webhookPath: string;
  hasVerifyToken: boolean;
  hasAppSecret: boolean;
  hasAccessToken: boolean;
  hasAccountId: boolean;
  apiVersion: string;
  readyToReceive: boolean;
  readyToReply: boolean;
}

export type InstagramFilterStatus = 'open' | 'archived' | 'all';

export interface InstagramAiDraftToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary?: string;
}

export interface AiClientDraftWarning {
  code: 'unverified_price' | 'unauthorized_discount' | 'internal_leak' | 'policy_violation';
  severity: 'high' | 'medium';
  message: string;
}

export interface InstagramAiDraftResult {
  reply: string;
  toolCalls: InstagramAiDraftToolTrace[];
  model: string;
  warnings?: AiClientDraftWarning[];
}

export type AiReplyExampleStatus = 'pending' | 'approved' | 'rejected';

export interface AiReplyExampleRecord {
  id: number;
  channel: string;
  conversationId: number | null;
  category: string;
  tags: string[];
  clientQuestion: string;
  aiDraft: string | null;
  operatorReply: string;
  sanitizedReply: string;
  status: AiReplyExampleStatus;
  notes: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface AiReplyConflictItem {
  targetId: string;
  targetDbId: number | null;
  targetTitle: string;
  severity: 'high' | 'medium';
  reason: string;
  suggestion: string;
}

export interface AiReplyConflictCheckResult {
  hasConflict: boolean;
  checkedAgainstCount: number;
  usedAiCheck: boolean;
  conflicts: AiReplyConflictItem[];
}

function extractError(error: unknown): string {
  if (error && typeof error === 'object') {
    const anyErr = error as { response?: { data?: { message?: string; error?: string } }; message?: string };
    const serverMsg = anyErr.response?.data?.message || anyErr.response?.data?.error;
    if (serverMsg) return serverMsg;
    if (anyErr.message) return anyErr.message;
  }
  return 'Не удалось выполнить запрос';
}

async function get<T>(url: string): Promise<T> {
  try {
    const res = await apiClient.get<T>(url);
    return res.data;
  } catch (err) {
    throw new Error(extractError(err));
  }
}

async function post<T>(url: string, body?: unknown, timeout?: number): Promise<T> {
  try {
    const res = await apiClient.post<T>(url, body, timeout ? { timeout } : undefined);
    return res.data;
  } catch (err) {
    throw new Error(extractError(err));
  }
}

export const instagramApi = {
  status: () => get<InstagramConfigStatus>('/instagram/status'),
  unreadCount: () => get<{ unread: number }>('/instagram/unread-count'),
  listConversations: (status: InstagramFilterStatus = 'open', search = '') => {
    const params = new URLSearchParams();
    params.set('status', status);
    if (search.trim()) params.set('search', search.trim());
    return get<{ conversations: InstagramConversation[]; unreadTotal: number }>(
      `/instagram/conversations?${params.toString()}`,
    );
  },
  getConversation: (id: number) =>
    get<{ conversation: InstagramConversation; messages: InstagramMessage[] }>(
      `/instagram/conversations/${id}`,
    ),
  sendMessage: (id: number, text: string, aiDraftText?: string) =>
    post<{ conversation: InstagramConversation; message: InstagramMessage }>(
      `/instagram/conversations/${id}/messages`,
      aiDraftText ? { text, aiDraftText } : { text },
    ),
  generateAiDraft: (id: number) =>
    post<InstagramAiDraftResult>(`/instagram/conversations/${id}/ai-draft`, undefined, 90_000),
  listReplyExamples: (status?: string) =>
    get<{ items: AiReplyExampleRecord[]; pendingCount: number; approvedCount: number }>(
      status ? `/ai-chat/reply-examples?status=${encodeURIComponent(status)}` : '/ai-chat/reply-examples',
    ),
  checkReplyExampleConflicts: (payload: {
    excludeId?: number | null;
    clientQuestion: string;
    operatorReply: string;
    category?: string;
  }) => post<AiReplyConflictCheckResult>('/ai-chat/reply-examples/check-conflicts', payload, 30_000),
  saveReplyExample: (payload: {
    channel?: 'instagram' | 'web' | 'telegram';
    conversationId?: number | null;
    clientQuestion: string;
    aiDraft?: string | null;
    operatorReply: string;
    category?: string;
    status?: 'pending' | 'approved';
    replaceIds?: number[];
  }) => post<AiReplyExampleRecord>('/ai-chat/reply-examples', { channel: payload.channel ?? 'instagram', ...payload }),
  updateReplyExample: async (
    id: number,
    patch: { status?: AiReplyExampleStatus; sanitizedReply?: string; category?: string; replaceIds?: number[] },
  ): Promise<AiReplyExampleRecord> => {
    try {
      const res = await apiClient.patch<AiReplyExampleRecord>(`/ai-chat/reply-examples/${id}`, patch);
      return res.data;
    } catch (err) {
      throw new Error(extractError(err));
    }
  },
  deleteReplyExample: async (id: number): Promise<void> => {
    try {
      await apiClient.delete(`/ai-chat/reply-examples/${id}`);
    } catch (err) {
      throw new Error(extractError(err));
    }
  },
  archive: (id: number) =>
    post<{ conversation: InstagramConversation }>(`/instagram/conversations/${id}/archive`),
  reopen: (id: number) =>
    post<{ conversation: InstagramConversation }>(`/instagram/conversations/${id}/reopen`),
  testIncoming: (payload: { username?: string; fullName?: string; text: string }) =>
    post<{ conversation: InstagramConversation; message: InstagramMessage }>(
      '/instagram/test-incoming',
      payload,
    ),
};
