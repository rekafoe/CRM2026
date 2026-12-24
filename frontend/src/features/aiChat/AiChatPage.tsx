import React, { useCallback, useEffect, useRef, useState } from 'react';
import { AdminPageLayout } from '../../components/admin/AdminPageLayout';
import { AppIcon } from '../../components/ui/AppIcon';
import { getErrorMessage } from '../../utils/errorUtils';
import {
  cancelAiChatGeneration,
  createAiChatSession,
  deleteAiChatMessage,
  deleteAiChatSession,
  getAiChatSession,
  getAiChatStatus,
  listAiChatSessions,
  sendAiChatMessage,
  type AiChatGenerationProgress,
  type AiChatMessage,
  type AiChatSession,
  type AiChatStatus,
} from './aiChatApi';
import './aiChat.css';

const ACTIVE_SESSION_STORAGE_KEY = 'crmAiChatActiveSessionId';
const POLL_INTERVAL_MS = 1500;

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
  const [scope, setScope] = useState<'mine' | 'all'>('mine');
  const [sessions, setSessions] = useState<AiChatSession[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [messages, setMessages] = useState<AiChatMessage[]>([]);
  const [input, setInput] = useState('');
  const [loadingInit, setLoadingInit] = useState(true);
  const [loadingMessages, setLoadingMessages] = useState(false);
  const [sending, setSending] = useState(false);
  const [generating, setGenerating] = useState(false);
  const [generation, setGeneration] = useState<AiChatGenerationProgress | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [cancelling, setCancelling] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const messagesEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const isReadOnlyForeignChat = Boolean(activeSession && activeSession.isOwn === false);
  const isBusy = sending || generating;

  const persistActiveSessionId = useCallback((id: number | null) => {
    try {
      if (id != null) {
        localStorage.setItem(ACTIVE_SESSION_STORAGE_KEY, String(id));
      } else {
        localStorage.removeItem(ACTIVE_SESSION_STORAGE_KEY);
      }
    } catch {}
  }, []);

  const scrollToBottom = useCallback(() => {
    requestAnimationFrame(() => {
      messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
    });
  }, []);

  const loadSessionMessages = useCallback(async (sessionId: number, silent = false) => {
    if (!silent) {
      setLoadingMessages(true);
      setError(null);
      if (sessionId !== activeSessionId) {
        setInput('');
      }
    }
    try {
      const res = await getAiChatSession(sessionId);
      setMessages(res.data.messages ?? []);
      setActiveSessionId(sessionId);
      persistActiveSessionId(sessionId);
      setGenerating(Boolean(res.data.generating));
      setGeneration(res.data.generation ?? null);
      setSessions((prev) =>
        prev.map((s) =>
          s.id === sessionId
            ? { ...s, ...res.data.session, isGenerating: Boolean(res.data.generating) }
            : s,
        ),
      );
      if (res.data.lastError) {
        setError(res.data.lastError);
      }
      if (!silent) scrollToBottom();
    } catch (err) {
      if (!silent) setError(getErrorMessage(err, 'Не удалось загрузить переписку'));
    } finally {
      if (!silent) setLoadingMessages(false);
    }
  }, [persistActiveSessionId, scrollToBottom]);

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
          let initialId = list[0].id;
          try {
            const savedRaw = localStorage.getItem(ACTIVE_SESSION_STORAGE_KEY);
            const savedId = savedRaw ? Number(savedRaw) : NaN;
            if (Number.isInteger(savedId) && list.some((s) => s.id === savedId)) {
              initialId = savedId;
            }
          } catch {}
          await loadSessionMessages(initialId);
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

  // Фоновый опрос активной сессии, пока Gemini думает на сервере (работает даже после возврата на вкладку)
  useEffect(() => {
    if (!generating || activeSessionId == null) return;
    let cancelled = false;
    const sessionId = activeSessionId;
    const timer = window.setInterval(() => {
      if (cancelled) return;
      void getAiChatSession(sessionId)
        .then((res) => {
          if (cancelled) return;
          setMessages((prev) => {
            const next = res.data.messages ?? [];
            if (next.length !== prev.length) scrollToBottom();
            return next;
          });
          const stillGenerating = Boolean(res.data.generating);
          setGenerating(stillGenerating);
          setGeneration(stillGenerating ? (res.data.generation ?? null) : null);
          setSessions((prev) =>
            prev.map((s) =>
              s.id === sessionId
                ? { ...s, ...res.data.session, isGenerating: stillGenerating }
                : s,
            ),
          );
          if (!stillGenerating && res.data.lastError) {
            setError(res.data.lastError);
          }
        })
        .catch(() => {
          // Сетевой сбой при опросе — попробуем на следующем тике
        });
    }, POLL_INTERVAL_MS);

    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [activeSessionId, generating, scrollToBottom]);

  // Живой секундомер, пока AI думает
  useEffect(() => {
    if (!isBusy) {
      setElapsedSec(0);
      return;
    }
    const baseMs = generation?.startedAt ? new Date(generation.startedAt).getTime() : Date.now();
    const tick = () => {
      const diff = Math.max(0, Math.floor((Date.now() - baseMs) / 1000));
      setElapsedSec(diff);
    };
    tick();
    const timer = window.setInterval(tick, 1000);
    return () => window.clearInterval(timer);
  }, [generation?.startedAt, isBusy]);

  const handleDismissErrorMessage = useCallback(
    async (messageId: number) => {
      if (activeSessionId == null) return;
      setMessages((prev) => prev.filter((m) => m.id !== messageId));
      try {
        await deleteAiChatMessage(activeSessionId, messageId);
      } catch (err) {
        setError(getErrorMessage(err, 'Не удалось закрыть сообщение об ошибке'));
        void loadSessionMessages(activeSessionId, true);
      }
    },
    [activeSessionId, loadSessionMessages],
  );

  const handleCancelGeneration = useCallback(async () => {
    if (activeSessionId == null || cancelling) return;
    setCancelling(true);
    try {
      await cancelAiChatGeneration(activeSessionId);
      setGenerating(false);
      setGeneration(null);
      setSessions((prev) =>
        prev.map((s) => (s.id === activeSessionId ? { ...s, isGenerating: false } : s)),
      );
    } catch (err) {
      setError(getErrorMessage(err, 'Не удалось остановить генерацию'));
    } finally {
      setCancelling(false);
    }
  }, [activeSessionId, cancelling]);

  const handleScopeChange = useCallback(
    async (nextScope: 'mine' | 'all') => {
      if (nextScope === scope) return;
      setScope(nextScope);
      setError(null);
      try {
        const res = await listAiChatSessions(nextScope);
        const list = res.data.items ?? [];
        setSessions(list);
        if (list.length > 0) {
          const keepCurrent = activeSessionId != null && list.some((s) => s.id === activeSessionId);
          if (!keepCurrent) {
            await loadSessionMessages(list[0].id);
          }
        } else {
          setActiveSessionId(null);
          setMessages([]);
          setGenerating(false);
          setGeneration(null);
        }
      } catch (err) {
        setError(getErrorMessage(err, 'Не удалось загрузить список чатов'));
      }
    },
    [activeSessionId, loadSessionMessages, scope],
  );

  const handleNewChat = useCallback(async () => {
    setError(null);
    try {
      const res = await createAiChatSession();
      const created = res.data;
      setSessions((prev) => [created, ...prev]);
      setActiveSessionId(created.id);
      persistActiveSessionId(created.id);
      setMessages([]);
      setGenerating(false);
      setGeneration(null);
      textareaRef.current?.focus();
    } catch (err) {
      setError(getErrorMessage(err, 'Не удалось создать чат'));
    }
  }, [persistActiveSessionId]);

  const handleDeleteSession = useCallback(
    async (e: React.MouseEvent, sessionId: number) => {
      e.stopPropagation();
      setError(null);
      try {
        await deleteAiChatSession(sessionId);
        setSessions((prev) => {
          const next = prev.filter((s) => s.id !== sessionId);
          if (activeSessionId === sessionId) {
            setGenerating(false);
            if (next.length > 0) {
              void loadSessionMessages(next[0].id);
            } else {
              setActiveSessionId(null);
              persistActiveSessionId(null);
              setMessages([]);
            }
          }
          return next;
        });
      } catch (err) {
        setError(getErrorMessage(err, 'Не удалось удалить чат'));
      }
    },
    [activeSessionId, loadSessionMessages, persistActiveSessionId],
  );

  const handleSend = useCallback(
    async (overrideText?: string) => {
      const text = (overrideText ?? input).trim();
      if (!text || isBusy) return;

      setError(null);
      setSending(true);

      let targetSessionId = activeSessionId;
      try {
        if (targetSessionId == null) {
          const createdRes = await createAiChatSession();
          targetSessionId = createdRes.data.id;
          setSessions((prev) => [createdRes.data, ...prev]);
          setActiveSessionId(targetSessionId);
          persistActiveSessionId(targetSessionId);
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
        const { session: updatedSession, userMessage, generating: isGen } = res.data;

        setMessages((prev) => [
          ...prev.filter((m) => m.id !== optimisticUserMsg.id),
          userMessage,
        ]);
        setSessions((prev) => {
          const others = prev.filter((s) => s.id !== updatedSession.id);
          return [{ ...updatedSession, isGenerating: isGen }, ...others];
        });
        setGenerating(Boolean(isGen));
        setGeneration(
          isGen
            ? { step: 'Анализирую запрос в Gemini...', startedAt: new Date().toISOString() }
            : null,
        );
        scrollToBottom();
      } catch (err: any) {
        setMessages((prev) => prev.filter((m) => m.id > 0));
        if (err?.response?.status === 409 && targetSessionId != null) {
          setGenerating(true);
          void loadSessionMessages(targetSessionId, true);
        } else {
          setError(getErrorMessage(err, 'Ошибка при обращении к Gemini API'));
        }
      } finally {
        setSending(false);
        textareaRef.current?.focus();
      }
    },
    [activeSessionId, input, isBusy, persistActiveSessionId, scrollToBottom],
  );

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      void handleSend();
    }
  };

  const modelBadge = status
    ? `${status.model} · ${status.thinkingLevel}`
    : 'gemini-helium · medium';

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

          {status?.isAdmin ? (
            <div className="ai-chat__scope-tabs" role="tablist" aria-label="Фильтр чатов">
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'mine'}
                className={`ai-chat__scope-tab ${scope === 'mine' ? 'is-active' : ''}`}
                onClick={() => void handleScopeChange('mine')}
              >
                Мои
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={scope === 'all'}
                className={`ai-chat__scope-tab ${scope === 'all' ? 'is-active' : ''}`}
                onClick={() => void handleScopeChange('all')}
              >
                Все чаты
              </button>
            </div>
          ) : null}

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
                  <div className="ai-chat__session-info">
                    <div className="ai-chat__session-title" title={s.title}>
                      {s.isGenerating ? <span className="ai-chat__session-busy" title="AI думает в фоне" /> : null}
                      <span>{s.title}</span>
                    </div>
                    {scope === 'all' && s.userName ? (
                      <div className="ai-chat__session-author">
                        {s.isOwn ? `${s.userName} (вы)` : s.userName}
                      </div>
                    ) : null}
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
                      disabled={isBusy}
                    >
                      {prompt}
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              messages.map((msg) => {
                const isErrorMsg = msg.model === 'error';
                return (
                  <div
                    key={msg.id}
                    className={`ai-chat__msg ai-chat__msg--${msg.role}`}
                  >
                    <div
                      className={`ai-chat__msg-bubble ${
                        isErrorMsg ? 'ai-chat__msg-bubble--error' : ''
                      }`}
                    >
                      {isErrorMsg ? (
                        <div className="ai-chat__msg-error-head">
                          <span className="ai-chat__msg-error-title">
                            <AppIcon name="warning" size="xs" />
                            <span>Ошибка получения ответа</span>
                          </span>
                          <button
                            type="button"
                            className="ai-chat__msg-error-close"
                            title="Закрыть ошибку"
                            aria-label="Закрыть ошибку"
                            onClick={() => void handleDismissErrorMessage(msg.id)}
                          >
                            ×
                          </button>
                        </div>
                      ) : null}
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
                        <span>
                          {msg.role === 'user'
                            ? isReadOnlyForeignChat && activeSession?.userName
                              ? activeSession.userName
                              : 'Вы'
                            : isErrorMsg
                              ? 'Система'
                              : msg.model || 'Gemini'}
                        </span>
                        <span>{formatTime(msg.createdAt)}</span>
                      </div>
                    </div>
                  </div>
                );
              })
            )}

            {isBusy ? (
              <div className="ai-chat__msg ai-chat__msg--assistant">
                <div className="ai-chat__msg-bubble ai-chat__thinking">
                  <span className="ai-chat__dot-pulse" />
                  <div className="ai-chat__thinking-body">
                    <div className="ai-chat__thinking-step">
                      {generation?.step || 'Gemini анализирует запрос...'}
                      <span className="ai-chat__thinking-timer"> · {elapsedSec} сек</span>
                    </div>
                    <div className="ai-chat__thinking-hint">
                      Можно закрыть вкладку — ответ сохранится в этом чате
                    </div>
                  </div>
                  {generating && !isReadOnlyForeignChat ? (
                    <button
                      type="button"
                      className="ai-chat__cancel-btn"
                      onClick={() => void handleCancelGeneration()}
                      disabled={cancelling}
                    >
                      {cancelling ? 'Стоп...' : 'Остановить'}
                    </button>
                  ) : null}
                </div>
              </div>
            ) : null}
            <div ref={messagesEndRef} />
          </div>

          {isReadOnlyForeignChat ? (
            <div className="ai-chat__readonly-bar">
              Просмотр чата сотрудника <strong>{activeSession?.userName || 'пользователя'}</strong> (только чтение).
              Чтобы задать свой вопрос, нажмите «Новый чат» слева.
            </div>
          ) : (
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
                disabled={isBusy}
              />
              <button
                type="submit"
                className="ai-chat__send-btn"
                disabled={isBusy || !input.trim()}
              >
                {isBusy ? 'Думаю...' : 'Отправить'}
              </button>
            </form>
          )}
        </section>
      </div>
    </AdminPageLayout>
  );
};
