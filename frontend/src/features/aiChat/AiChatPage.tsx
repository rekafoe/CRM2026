import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AdminPageLayout } from '../../components/admin/AdminPageLayout';
import { AppIcon } from '../../components/ui/AppIcon';
import { getErrorMessage } from '../../utils/errorUtils';
import {
  createAiChatSession,
  deleteAiChatSession,
  getAiChatSession,
  getAiChatStatus,
  listAiChatSessions,
  sendAiChatMessage,
  type AiChatMessage,
  type AiChatSession,
  type AiChatStatus,
} from './aiChatApi';
import './aiChat.css';

const STARTER_PROMPTS = [
  'Клиент хочет 1000 визиток по лучшей цене, двусторонние, плотная бумага. Какие параметры уточнить и какие варианты цены есть?',
  'Какие типы цен и сроки производства сейчас активны в CRM?',
  'Посмотри популярные заказы на листовки и посчитай 500 шт по всем тарифам.',
];

const TOOL_LABELS: Record<string, string> = {
  search_products: 'Поиск продуктов',
  get_product_schema: 'Схема продукта',
  list_price_types: 'Типы цен',
  calculate_price_matrix: 'Калькулятор CRM',
  get_popular_order_configs: 'История заказов',
  search_knowledge_base: 'База знаний',
};

function formatTime(iso: string): string {
  try {
    const normalized = iso.includes('T') ? iso : `${iso.replace(' ', 'T')}Z`;
    return new Intl.DateTimeFormat('ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(normalized));
  } catch {
    return '';
  }
}

function renderFormattedText(text: string): React.ReactNode {
  const lines = text.split('\n');
  return lines.map((line, idx) => {
    const parts = line.split(/(\*\*[^*]+\*\*|`[^`]+`)/g);
    return (
      <React.Fragment key={idx}>
        {parts.map((part, pIdx) => {
          if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
            return <strong key={pIdx}>{part.slice(2, -2)}</strong>;
          }
          if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
            return <code key={pIdx} className="ai-chat__inline-code">{part.slice(1, -1)}</code>;
          }
          return <React.Fragment key={pIdx}>{part}</React.Fragment>;
        })}
        {idx < lines.length - 1 ? <br /> : null}
      </React.Fragment>
    );
  });
}

export const AiChatPage: React.FC = () => {
  const [status, setStatus] = useState<AiChatStatus | null>(null);
  const [sessions, setSessions] = useState<AiChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loadingInit, setLoadingInit] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    });
  }, []);

  const loadSessionMessages = useCallback(async (sessionId: number) => {
    setLoadingMessages(true);
    setError(null);
    try {
      const res = await getAiChatSession(sessionId);
      setMessages(res.data.messages ?? []);
      setActiveSessionId(sessionId);
      scrollToBottom();
    } catch (err) {
      setError(getErrorMessage(err, 'Не удалось загрузить переписку'));
    } finally {
      setLoadingMessages(false);
    }
  }, [scrollToBottom]);

  useEffect(() => {
    let cancelled = false;
    async function init() {
      setLoadingInit(true);
      setError(null);
      try {
        const [statusRes, sessionsRes] = await Promise.all([
          getAiChatStatus(),
          listAiChatSessions(),
        ]);
        if (cancelled) return;
        setStatus(statusRes.data);
        const list = sessionsRes.data.items ?? [];
        setSessions(list);
        if (list.length > 0) {
          await loadSessionMessages(list[0].id);
        }
      } catch (err) {
        if (!cancelled) setError(getErrorMessage(err, 'Не удалось инициализировать AI Chat'));
      } finally {
        if (!cancelled) setLoadingInit(false);
      }
    }
    void init();
    return () => {
      cancelled = true;
    };
  }, [loadSessionMessages]);

  const handleNewChat = useCallback(async () => {
    setError(null);
    try {
      const res = await createAiChatSession();
      const created = res.data;
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      setMessages([]);
      textareaRef.current?.focus();
    } catch (err) {
      setError(getErrorMessage(err, 'Не удалось создать чат'));
    }
  }, []);

  const handleDeleteSession = useCallback(
    async (e: React.MouseEvent, sessionId: number) => {
      e.stopPropagation();
      setError(null);
      try {
        await deleteAiChatSession(sessionId);
        setSessions((prev) => {
          const next = prev.filter((s) => s.id !== sessionId);
          if (activeSessionId === sessionId) {
            if (next.length > 0) {
              void loadSessionMessages(next[0].id);
            } else {
              setActiveSessionId(null);
              setMessages([]);
            }
          }
          return next;
        });
      } catch (err) {
        setError(getErrorMessage(err, 'Не удалось удалить чат'));
      }
    },
    [activeSessionId, loadSessionMessages],
  );

  const handleSend = useCallback(
    async (overrideText?: string) => {
      const text = (overrideText ?? input).trim();
      if (!text || sending) return;

      setError(null);
      setSending(true);

      let targetSessionId = activeSessionId;
      try {
        if (targetSessionId == null) {
          const createdRes = await createAiChatSession();
          targetSessionId = createdRes.data.id;
          setSessions((prev) => [createdRes.data, ...prev]);
          setActiveSessionId(targetSessionId);
        }

        const optimisticUserMsg: AiChatMessage = {
          id: -Date.now(),
          sessionId: targetSessionId,
          role: 'user',
          content: text,
          toolCalls: [],
          model: null,
          createdAt: new Date().toISOString(),
        };
        setMessages((prev) => [...prev, optimisticUserMsg]);
        if (!overrideText) setInput('');
        scrollToBottom();

        const res = await sendAiChatMessage(targetSessionId, text);
        const { session: updatedSession, userMessage, assistantMessage } = res.data;

        setMessages((prev) => [
          ...prev.filter((m) => m.id !== optimisticUserMsg.id),
          userMessage,
          assistantMessage,
        ]);
        setSessions((prev) => {
          const others = prev.filter((s) => s.id !== updatedSession.id);
          return [updatedSession, ...others];
        });
        scrollToBottom();
      } catch (err) {
        setMessages((prev) => prev.filter((m) => m.id > 0));
        setError(getErrorMessage(err, 'Ошибка при обращении к Gemini API'));
      } finally {
        setSending(false);
        textareaRef.current?.focus();
      }
    },
    [activeSessionId, input, scrollToBottom, sending],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const modelBadge = status
    ? `${status.model} · ${status.thinkingLevel}`
    : 'gemini-4-hydrogen · medium';

  return (
    <AdminPageLayout
      title="AI Chat"
      titleSuffix="beta"
      icon={<AppIcon name="sparkles" size="md" />}
      description="Ассистент просчётов по актуальным продуктам, ценам и заказам CRM"
      backTo="/"
      className="ai-chat-page"
      headerExtra={
        <div className="ai-chat__status-pill" title="Активная модель Gemini API">
          <span
            className={`ai-chat__status-dot ${
              status?.configured ? 'is-ok' : 'is-warn'
            }`}
          />
          <span>{modelBadge}</span>
        </div>
      }
    >
      {status && !status.configured ? (
        <div className="ai-chat__config-banner" role="alert">
          <AppIcon name="warning" size="sm" />
          <div>
            <strong>GEMINI_API_KEY не задан на сервере.</strong> Добавьте{' '}
            <code>GEMINI_API_KEY=...</code> в <code>backend/.env</code> (при желании также{' '}
            <code>GEMINI_MODEL=gemini-4-neon</code> и <code>GEMINI_THINKING_LEVEL=medium</code>) и перезапустите backend.
          </div>
        </div>
      ) : null}

      {error ? (
        <div className="ai-chat__error-banner" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setError(null)} aria-label="Закрыть ошибку">
            ×
          </button>
        </div>
      ) : null}

      <div className="ai-chat__shell">
        <aside className="ai-chat__sidebar" aria-label="История чатов">
          <button
            type="button"
            className="ai-chat__new-btn"
            onClick={() => void handleNewChat()}
            disabled={sending}
          >
            <AppIcon name="plus" size="sm" />
            <span>Новый чат</span>
          </button>

          <div className="ai-chat__sessions">
            {loadingInit ? (
              <div className="ai-chat__sidebar-empty">Загрузка чатов...</div>
            ) : sessions.length === 0 ? (
              <div className="ai-chat__sidebar-empty">
                Пока нет диалогов. Задайте первый вопрос справа.
              </div>
            ) : (
              sessions.map((s) => (
                <div
                  key={s.id}
                  role="button"
                  tabIndex={0}
                  className={`ai-chat__session-item ${
                    s.id === activeSessionId ? 'is-active' : ''
                  }`}
                  onClick={() => void loadSessionMessages(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter' || e.key === ' ') {
                      e.preventDefault();
                      void loadSessionMessages(s.id);
                    }
                  }}
                >
                  <div className="ai-chat__session-title" title={s.title}>
                    {s.title}
                  </div>
                  <button
                    type="button"
                    className="ai-chat__session-del"
                    title="Удалить чат"
                    aria-label="Удалить чат"
                    onClick={(e) => void handleDeleteSession(e, s.id)}
                  >
                    <AppIcon name="trash" size="xs" />
                  </button>
                </div>
              ))
            )}
          </div>
        </aside>

        <section className="ai-chat__main" aria-label="Диалог с AI">
          <div className="ai-chat__messages">
            {loadingMessages ? (
              <div className="ai-chat__empty">Загрузка сообщений...</div>
            ) : messages.length === 0 ? (
              <div className="ai-chat__welcome">
                <div className="ai-chat__welcome-icon">
                  <AppIcon name="sparkles" size="lg" />
                </div>
                <h2>AI-помощник по просчётам CRM</h2>
                <p>
                  Опишите запрос клиента своими словами. Ассистент сам проверит каталог продуктов,
                  уточнит недостающие параметры и рассчитает цены через калькулятор CRM по всем тарифам.
                </p>
                <div className="ai-chat__starters">
                  {STARTER_PROMPTS.map((prompt, i) => (
                    <button
                      key={i}
                      type="button"
                      className="ai-chat__starter-btn"
                      onClick={() => void handleSend(prompt)}
                      disabled={sending}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => (
                <div
                  key={msg.id}
                  className={`ai-chat__msg ai-chat__msg--${msg.role}`}
                >
                  <div className="ai-chat__msg-bubble">
                    {msg.toolCalls.length > 0 ? (
                      <div className="ai-chat__tools" aria-label="Использованные данные CRM">
                        {msg.toolCalls.map((tc, idx) => (
                          <span
                            key={`${tc.name}-${idx}`}
                            className={`ai-chat__tool-chip ${tc.ok ? '' : 'is-err'}`}
                            title={tc.summary || tc.name}
                          >
                            {TOOL_LABELS[tc.name] || tc.name}
                            {tc.summary ? `: ${tc.summary}` : ''}
                          </span>
                        ))}
                      </div>
                    ) : null}
                    <div className="ai-chat__msg-text">
                      {renderFormattedText(msg.content)}
                    </div>
                    <div className="ai-chat__msg-meta">
                      <span>{msg.role === 'user' ? 'Вы' : msg.model || 'Gemini'}</span>
                      <span>{formatTime(msg.createdAt)}</span>
                    </div>
                  </div>
                </div>
              ))
            )}

            {sending ? (
              <div className="ai-chat__msg ai-chat__msg--assistant">
                <div className="ai-chat__msg-bubble ai-chat__thinking">
                  <span className="ai-chat__dot-pulse" />
                  <span>Gemini проверяет каталог и считает цены в CRM...</span>
                </div>
              </div>
            ) : null}
            <div ref={messagesEndRef} />
          </div>

          <form
            className="ai-chat__composer"
            onSubmit={(e) => {
              e.preventDefault();
              void handleSend();
            }}
          >
            <textarea
              ref={textareaRef}
              className="ai-chat__input"
              rows={2}
              placeholder="Например: клиент хочет 1000 визиток по лучшей цене, двусторонние, плотная бумага..."
              value={input}
              onChange={(e) => setInput(e.target.value)}
              onKeyDown={handleKeyDown}
              disabled={sending}
            />
            <button
              type="submit"
              className="ai-chat__send-btn"
              disabled={sending || !input.trim()}
            >
              {sending ? 'Думаю...' : 'Отправить'}
            </button>
          </form>
        </section>
      </div>
    </AdminPageLayout>
  );
};
