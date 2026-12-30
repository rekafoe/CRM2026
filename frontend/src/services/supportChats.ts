import { apiClient } from '../utils/api';
import type { InstagramAiDraftResult } from './instagram';

export type ChatFilter = 'unassigned' | 'unanswered' | 'mine' | 'open' | 'closed';

export interface OperatorConversation {
  id: string;
  customerName: string;
  customerEmail: string | null;
  customerPhone: string | null;
  topic: string;
  topicLabel: string;
  channel: 'website' | 'telegram' | 'staff';
  telegramAccountKey?: string | null;
  telegramAccountLabel?: string | null;
  customerAvatarUrl?: string | null;
  orderRef: string | null;
  crmOrderId: number | null;
  crmOrderNumber: string | null;
  peerUserId?: number | null;
  status: 'open' | 'closed';
  assignedUserId: number | null;
  assignedUserName: string | null;
  mine: boolean;
  lastMessagePreview: string;
  lastMessageAt: string;
  operatorUnread: number;
  awaitingReply: boolean;
  waitingSince: string | null;
}

export interface ChatAttachment {
  name: string;
  mimeType: string;
  size: number;
  fileName: string;
  url: string;
}

export interface OperatorMessage {
  id: string;
  direction: 'in' | 'out' | 'note';
  text: string;
  operatorName: string | null;
  createdAt: string;
  attachment?: ChatAttachment;
}

export interface ReplyScript {
  id: number;
  title: string;
  body: string;
}

export interface ChatOperator {
  id: number;
  name: string;
}

export interface CurrentStaff {
  id: number;
  name: string;
  role: string;
}

function messageOf(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') {
    return error.message;
  }
  return 'Не удалось выполнить запрос';
}

async function get<T>(url: string): Promise<T> {
  try {
    const response = await apiClient.get<T>(url);
    return response.data;
  } catch (error) {
    throw new Error(messageOf(error));
  }
}

async function send<T>(
  url: string,
  body?: unknown,
  method: 'post' | 'patch' | 'delete' = 'post',
  timeout?: number,
): Promise<T> {
  try {
    const response = await apiClient.request<T>({
      url,
      method,
      data: body,
      ...(timeout ? { timeout } : {}),
    });
    return response.data;
  } catch (error) {
    throw new Error(messageOf(error));
  }
}

export interface TelegramAccountOption {
  key: string;
  label: string;
  count: number;
}

export interface ChatPresenceEntry {
  userId: number;
  name: string;
  typing: boolean;
  updatedAt: number;
}

export interface ChatAttachmentsDiskStats {
  filesCount: number;
  totalBytes: number;
  oldestFileAt: string | null;
  retentionDays: number;
}

export const supportChatsApi = {
  me: () => get<CurrentStaff>('/auth/me'),
  attention: () => get<{ count: number }>('/chats/attention'),
  telegramAccounts: () => get<{ accounts: TelegramAccountOption[] }>('/chats/telegram-accounts'),
  attachmentsStats: () => get<ChatAttachmentsDiskStats>('/chats/attachments-stats'),
  cleanupAttachments: (retentionDays?: number) =>
    send<{ deletedFiles: number; freedBytes: number; retentionDays: number }>(
      '/chats/attachments-cleanup',
      retentionDays ? { retentionDays } : undefined,
    ),
  getStreamUrl: async (): Promise<string> => {
    const { token } = await get<{ token: string }>('/chats/stream/token');
    const base = (apiClient.defaults.baseURL || '/api').replace(/\/+$/, '');
    const origin = /^https?:\/\//i.test(base)
      ? new URL(base).origin
      : window.location.origin;
    return `${origin}/api/chats/stream?token=${encodeURIComponent(token)}`;
  },
  resolveAvatarUrl: (rawUrl?: string | null): string | null => {
    if (!rawUrl) return null;
    if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
    const base = (apiClient.defaults.baseURL || '/api').replace(/\/+$/, '');
    const origin = /^https?:\/\//i.test(base)
      ? new URL(base).origin
      : window.location.origin;
    return `${origin}${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`;
  },
  list: (
    filter: ChatFilter,
    channel?: 'website' | 'telegram',
    accountKey?: string,
    query?: string,
    pagination?: { limit?: number; offset?: number },
  ) => {
    const params = new URLSearchParams({ filter });
    if (channel) params.set('channel', channel);
    if (channel === 'telegram' && accountKey) params.set('accountKey', accountKey);
    if (query && query.trim()) params.set('q', query.trim());
    if (pagination?.limit) params.set('limit', String(pagination.limit));
    if (pagination?.offset) params.set('offset', String(pagination.offset));
    return get<{
      conversations: OperatorConversation[];
      unassignedCount: number;
      unansweredCount?: number;
      hasMore?: boolean;
      nextOffset?: number | null;
    }>(
      `/chats/conversations?${params.toString()}`,
    );
  },
  addNote: (id: string, text: string) =>
    send<{ conversation: OperatorConversation; message: OperatorMessage }>(
      `/chats/conversations/${encodeURIComponent(id)}/notes`,
      { text },
    ),
  listStaff: () => get<{ conversations: OperatorConversation[] }>('/chats/staff'),
  openStaff: (userId: number) =>
    send<{ conversation: OperatorConversation }>('/chats/staff', { userId }),
  detail: (id: string, pagination?: { beforeId?: string; limit?: number }) => {
    const params = new URLSearchParams();
    if (pagination?.beforeId) params.set('beforeId', pagination.beforeId);
    if (pagination?.limit) params.set('limit', String(pagination.limit));
    const qs = params.toString();
    return get<{
      conversation: OperatorConversation;
      messages: OperatorMessage[];
      presence?: ChatPresenceEntry[];
      hasMoreMessages?: boolean;
      oldestMessageId?: string | null;
    }>(
      `/chats/conversations/${encodeURIComponent(id)}${qs ? `?${qs}` : ''}`,
    );
  },
  claim: (id: string, takeOver = false) =>
    send<{ conversation: OperatorConversation }>(
      `/chats/conversations/${encodeURIComponent(id)}/claim`,
      takeOver ? { takeOver: true } : undefined,
    ),
  presence: (id: string, payload: { active?: boolean; typing?: boolean }) =>
    send<{ ok: boolean; presence: ChatPresenceEntry[] }>(
      `/chats/conversations/${encodeURIComponent(id)}/presence`,
      payload,
    ),
  transfer: (id: string, userId: number) =>
    send<{ conversation: OperatorConversation }>(`/chats/conversations/${encodeURIComponent(id)}/transfer`, { userId }),
  release: (id: string) =>
    send<{ conversation: OperatorConversation }>(`/chats/conversations/${encodeURIComponent(id)}/release`),
  close: (id: string) =>
    send<{ conversation: OperatorConversation }>(`/chats/conversations/${encodeURIComponent(id)}/close`),
  reply: (id: string, text: string, aiDraftText?: string) =>
    send<{ conversation: OperatorConversation; message: OperatorMessage }>(
      `/chats/conversations/${encodeURIComponent(id)}/messages`,
      aiDraftText ? { text, aiDraftText } : { text },
    ),
  deleteMessage: (id: string, messageId: string) =>
    send<{ ok: boolean; deletedId: string; conversation: OperatorConversation }>(
      `/chats/conversations/${encodeURIComponent(id)}/messages/${encodeURIComponent(messageId)}`,
      undefined,
      'delete',
    ),
  replyWithAttachment: async (id: string, file: File, text?: string) => {
    const form = new FormData();
    form.append('file', file);
    if (text && text.trim()) form.append('text', text.trim());
    try {
      const response = await apiClient.post<{ conversation: OperatorConversation; message: OperatorMessage }>(
        `/chats/conversations/${encodeURIComponent(id)}/attachments`,
        form,
        { headers: { 'Content-Type': 'multipart/form-data' } },
      );
      return response.data;
    } catch (error) {
      throw new Error(messageOf(error));
    }
  },
  fetchAttachmentBlob: async (url: string): Promise<Blob> => {
    try {
      const response = await apiClient.get<Blob>(url, { responseType: 'blob' });
      return response.data;
    } catch (error) {
      throw new Error(messageOf(error));
    }
  },
  getAttachmentDownloadUrl: async (fileName: string): Promise<string> => {
    try {
      const response = await apiClient.get<{ url: string }>(
        `/chats/attachments/${encodeURIComponent(fileName)}/link`,
      );
      const rawUrl = response.data.url;
      if (/^https?:\/\//i.test(rawUrl)) return rawUrl;
      const base = (apiClient.defaults.baseURL || '/api').replace(/\/+$/, '');
      const origin = /^https?:\/\//i.test(base)
        ? new URL(base).origin
        : window.location.origin;
      return `${origin}${rawUrl.startsWith('/') ? rawUrl : `/${rawUrl}`}`;
    } catch (error) {
      throw new Error(messageOf(error));
    }
  },
  generateAiDraft: (id: string) =>
    send<InstagramAiDraftResult>(
      `/chats/conversations/${encodeURIComponent(id)}/ai-draft`,
      undefined,
      'post',
      90_000,
    ),
  operators: () => get<{ operators: ChatOperator[] }>('/chats/operators'),
  scripts: () => get<{ scripts: ReplyScript[] }>('/chats/scripts'),
  createScript: (title: string, body: string) =>
    send<{ script: ReplyScript }>('/chats/scripts', { title, body }),
  updateScript: (id: number, title: string, body: string) =>
    send<{ script: ReplyScript }>(`/chats/scripts/${id}`, { title, body }, 'patch'),
  hideScript: (id: number) => send<{ ok: boolean }>(`/chats/scripts/${id}`, undefined, 'delete'),
};
