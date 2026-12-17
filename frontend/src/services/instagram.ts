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

async function post<T>(url: string, body?: unknown): Promise<T> {
  try {
    const res = await apiClient.post<T>(url, body);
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
  sendMessage: (id: number, text: string) =>
    post<{ conversation: InstagramConversation; message: InstagramMessage }>(
      `/instagram/conversations/${id}/messages`,
      { text },
    ),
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
