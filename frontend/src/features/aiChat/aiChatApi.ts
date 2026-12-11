import { api } from '../../api';

export interface AiChatToolTrace {
  name: string;
  args: Record<string, unknown>;
  ok: boolean;
  summary?: string;
}

export interface AiChatGenerationProgress {
  step: string;
  startedAt: string;
}

export interface AiChatSession {
  id: number;
  userId: number;
  userName?: string;
  isOwn?: boolean;
  title: string;
  model: string;
  createdAt: string;
  updatedAt: string;
  messageCount?: number;
  isGenerating?: boolean;
}

export interface AiChatMessage {
  id: number;
  sessionId: number;
  role: 'user' | 'assistant';
  content: string;
  toolCalls: AiChatToolTrace[];
  model: string | null;
  createdAt: string;
}

export interface AiChatStatus {
  configured: boolean;
  model: string;
  thinkingLevel: string;
  isAdmin?: boolean;
}

export const getAiChatStatus = () => api.get<AiChatStatus>('/ai-chat/status');

export const listAiChatSessions = (scope: 'mine' | 'all' = 'mine') =>
  api.get<{ items: AiChatSession[] }>('/ai-chat/sessions', { params: { scope } });

export const createAiChatSession = (title?: string) =>
  api.post<AiChatSession>('/ai-chat/sessions', title ? { title } : {});

export const getAiChatSession = (sessionId: number) =>
  api.get<{
    session: AiChatSession;
    messages: AiChatMessage[];
    generating: boolean;
    generation?: AiChatGenerationProgress | null;
    lastError?: string | null;
  }>(`/ai-chat/sessions/${sessionId}`);

export const deleteAiChatSession = (sessionId: number) =>
  api.delete<void>(`/ai-chat/sessions/${sessionId}`);

export const cancelAiChatGeneration = (sessionId: number) =>
  api.post<{ cancelled: boolean }>(`/ai-chat/sessions/${sessionId}/cancel`);

export const deleteAiChatMessage = (sessionId: number, messageId: number) =>
  api.delete<void>(`/ai-chat/sessions/${sessionId}/messages/${messageId}`);

export const sendAiChatMessage = (sessionId: number, text: string) =>
  api.post<{
    session: AiChatSession;
    userMessage: AiChatMessage;
    generating: boolean;
  }>(`/ai-chat/sessions/${sessionId}/messages`, { text });
