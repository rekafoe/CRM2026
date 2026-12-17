import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { getCurrentUser } from '../../api';
import { AdminPageLayout } from '../../components/admin/AdminPageLayout';
import { AppIcon } from '../../components/ui/AppIcon';
import { useAdminBack } from '../../hooks/useAdminBack';
import {
  instagramApi,
  InstagramConfigStatus,
  InstagramConversation,
  InstagramFilterStatus,
  InstagramMessage,
} from '../../services/instagram';
import './InstagramInboxPage.css';

function displayName(conv: InstagramConversation): string {
  if (conv.fullName && conv.username) return `${conv.fullName} (@${conv.username})`;
  if (conv.username) return `@${conv.username}`;
  if (conv.fullName) return conv.fullName;
  return `IG #${conv.igUserId.slice(-8)}`;
}

function initials(conv: InstagramConversation): string {
  const src = conv.fullName || conv.username || conv.igUserId;
  return src.replace(/^@/, '').slice(0, 2).toUpperCase() || 'IG';
}

function formatListTime(value: string): string {
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date);
  }
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' }).format(date);
}

function formatFullTime(value: string): string {
  const date = new Date(value.includes('T') ? value : `${value.replace(' ', 'T')}Z`);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

export const InstagramInboxPage: React.FC = () => {
  const navigate = useNavigate();
  const goBack = useAdminBack();

  const [roleChecked, setRoleChecked] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);

  const [statusFilter, setStatusFilter] = useState<InstagramFilterStatus>('open');
  const [search, setSearch] = useState('');
  const [conversations, setConversations] = useState<InstagramConversation[]>([]);
  const [unreadTotal, setUnreadTotal] = useState(0);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [messages, setMessages] = useState<InstagramMessage[]>([]);
  const [configStatus, setConfigStatus] = useState<InstagramConfigStatus | null>(null);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [sending, setSending] = useState(false);

  const [setupOpen, setSetupOpen] = useState(false);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [testUsername, setTestUsername] = useState('client_printcore');
  const [testFullName, setTestFullName] = useState('Анна (тест)');
  const [testText, setTestText] = useState('Здравствуйте! Сколько стоят 500 визиток 300г с матовой ламинацией?');
  const [testSending, setTestSending] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);

  const selected = useMemo(
    () => conversations.find((c) => c.id === selectedId) || null,
    [conversations, selectedId],
  );

  useEffect(() => {
    let active = true;
    getCurrentUser()
      .then((res) => {
        if (!active) return;
        setIsAdmin(res.data?.role === 'admin');
        setRoleChecked(true);
      })
      .catch(() => {
        if (!active) return;
        setIsAdmin(false);
        setRoleChecked(true);
      });
    return () => {
      active = false;
    };
  }, []);

  const loadConfig = useCallback(async () => {
    try {
      const st = await instagramApi.status();
      setConfigStatus(st);
    } catch {
      // ignore
    }
  }, []);

  const loadConversations = useCallback(
    async (silent = false) => {
      if (!isAdmin) return;
      try {
        const data = await instagramApi.listConversations(statusFilter, search);
        setConversations(data.conversations);
        setUnreadTotal(data.unreadTotal);
        setError(null);
        if (!silent) {
          setSelectedId((prev) =>
            prev && data.conversations.some((c) => c.id === prev)
              ? prev
              : data.conversations[0]?.id ?? null,
          );
        }
      } catch (err) {
        if (!silent) setError(err instanceof Error ? err.message : 'Не удалось загрузить диалоги Instagram');
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [isAdmin, search, statusFilter],
  );

  const loadThread = useCallback(
    async (convId: number, silent = false) => {
      if (!isAdmin) return;
      try {
        const data = await instagramApi.getConversation(convId);
        setMessages(data.messages);
        setConversations((prev) =>
          prev.map((item) => (item.id === data.conversation.id ? { ...item, ...data.conversation } : item)),
        );
        if (!silent) setError(null);
      } catch (err) {
        if (!silent) setError(err instanceof Error ? err.message : 'Не удалось загрузить сообщения');
      }
    },
    [isAdmin],
  );

  useEffect(() => {
    if (!roleChecked || !isAdmin) return;
    void loadConfig();
  }, [roleChecked, isAdmin, loadConfig]);

  useEffect(() => {
    if (!roleChecked || !isAdmin) return;
    setLoading(true);
    void loadConversations(false);
  }, [roleChecked, isAdmin, loadConversations]);

  useEffect(() => {
    if (!selectedId || !isAdmin) {
      setMessages([]);
      return;
    }
    void loadThread(selectedId, false);
  }, [selectedId, isAdmin, loadThread]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, selectedId]);

  // Фоновое обновление каждые 8 секунд
  useEffect(() => {
    if (!roleChecked || !isAdmin) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      void loadConversations(true);
      if (selectedId) {
        void loadThread(selectedId, true);
      }
    }, 8000);
    return () => window.clearInterval(timer);
  }, [roleChecked, isAdmin, loadConversations, loadThread, selectedId]);

  const handleSendReply = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !draft.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      const res = await instagramApi.sendMessage(selected.id, draft.trim());
      setDraft('');
      setMessages((prev) =>
        prev.some((m) => m.id === res.message.id)
          ? prev.map((m) => (m.id === res.message.id ? res.message : m))
          : [...prev, res.message],
      );
      setConversations((prev) =>
        prev.map((c) => (c.id === res.conversation.id ? res.conversation : c)),
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось отправить сообщение');
    } finally {
      setSending(false);
    }
  };

  const handleToggleArchive = async () => {
    if (!selected) return;
    try {
      const res =
        selected.status === 'archived'
          ? await instagramApi.reopen(selected.id)
          : await instagramApi.archive(selected.id);
      setConversations((prev) => prev.map((c) => (c.id === res.conversation.id ? res.conversation : c)));
      void loadConversations(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось изменить статус диалога');
    }
  };

  const handleTestIncoming = async (event: FormEvent) => {
    event.preventDefault();
    if (!testText.trim() || testSending) return;
    setTestSending(true);
    setError(null);
    try {
      const res = await instagramApi.testIncoming({
        username: testUsername,
        fullName: testFullName,
        text: testText,
      });
      setSetupOpen(false);
      setStatusFilter('open');
      await loadConversations(false);
      setSelectedId(res.conversation.id);
      await loadThread(res.conversation.id, false);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось создать тестовое сообщение');
    } finally {
      setTestSending(false);
    }
  };

  const webhookFullUrl = useMemo(() => {
    const path = configStatus?.webhookPath || '/api/webhooks/instagram';
    if (typeof window === 'undefined') return path;
    return `${window.location.origin}${path}`;
  }, [configStatus?.webhookPath]);

  const handleCopyWebhook = async () => {
    try {
      await navigator.clipboard.writeText(webhookFullUrl);
      setCopiedWebhook(true);
      window.setTimeout(() => setCopiedWebhook(false), 2000);
    } catch {
      // ignore
    }
  };

  if (!roleChecked) {
    return <div className="loading-overlay">Проверка прав доступа...</div>;
  }

  if (!isAdmin) {
    return (
      <AdminPageLayout
        title="Instagram Direct"
        description="Раздел доступен только администраторам."
        icon={<AppIcon name="shield" size="lg" />}
        onBack={() => navigate('/')}
        backLabel="← В рабочее место"
      >
        <div className="ig-empty">
          <AppIcon name="shield" size="xl" />
          <strong>Доступ ограничен</strong>
          <span>Просмотр сообщений Instagram сейчас открыт только для администраторов CRM.</span>
        </div>
      </AdminPageLayout>
    );
  }

  return (
    <AdminPageLayout
      title="Instagram Direct"
      description="Входящие сообщения Instagram аккаунта (только администраторы)."
      icon={<AppIcon name="camera" size="lg" />}
      onBack={goBack}
      className="ig-inbox-page"
      headerExtra={
        <div className="ig-header-actions">
          <button
            type="button"
            className={`ig-status-pill ${configStatus?.readyToReceive ? 'is-ready' : 'is-warn'}`}
            onClick={() => setSetupOpen(true)}
            title="Статус подключения Meta Webhook и тестовое сообщение"
          >
            <span className="ig-status-dot" />
            {configStatus?.readyToReceive
              ? configStatus.readyToReply
                ? 'Подключён (приём + ответы)'
                : 'Подключён (только приём)'
              : 'Настроить подключение'}
          </button>
          <button
            type="button"
            className="ig-btn"
            onClick={() => {
              void loadConversations(false);
              if (selectedId) void loadThread(selectedId, false);
            }}
            title="Обновить список"
          >
            <AppIcon name="refresh" size="xs" />
            Обновить
          </button>
        </div>
      }
    >
      {error ? (
        <div className="ig-banner-error">
          <span>{error}</span>
          <button type="button" className="ig-btn" onClick={() => setError(null)}>
            Закрыть
          </button>
        </div>
      ) : null}

      <div className="ig-shell">
        <aside className="ig-sidebar">
          <div className="ig-sidebar__controls">
            <label className="ig-search">
              <AppIcon name="search" size="xs" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Поиск по @username или тексту..."
                aria-label="Поиск диалогов Instagram"
              />
            </label>
            <div className="ig-tabs" role="tablist">
              {(
                [
                  { id: 'open', label: unreadTotal > 0 ? `Открытые (${unreadTotal})` : 'Открытые' },
                  { id: 'archived', label: 'Архив' },
                  { id: 'all', label: 'Все' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  aria-selected={statusFilter === tab.id}
                  className={`ig-tab${statusFilter === tab.id ? ' is-active' : ''}`}
                  onClick={() => setStatusFilter(tab.id)}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          </div>

          <div className="ig-list">
            {loading ? (
              <div className="ig-empty">Загрузка диалогов...</div>
            ) : conversations.length === 0 ? (
              <div className="ig-empty">
                <AppIcon name="camera" size="lg" />
                <strong>Сообщений пока нет</strong>
                <span>Новые сообщения из Instagram Direct будут появляться здесь автоматически.</span>
                <button type="button" className="ig-btn" onClick={() => setSetupOpen(true)}>
                  Настройка и тест
                </button>
              </div>
            ) : (
              conversations.map((conv) => (
                <button
                  key={conv.id}
                  type="button"
                  className={`ig-conv-row${conv.id === selectedId ? ' is-selected' : ''}`}
                  onClick={() => setSelectedId(conv.id)}
                >
                  <div className="ig-avatar">
                    {conv.avatarUrl ? <img src={conv.avatarUrl} alt="" /> : initials(conv)}
                  </div>
                  <div className="ig-conv-body">
                    <div className="ig-conv-top">
                      <span className="ig-conv-name">{displayName(conv)}</span>
                      <span className="ig-conv-time">{formatListTime(conv.lastMessageAt)}</span>
                    </div>
                    <div className="ig-conv-bottom">
                      <span className="ig-conv-preview">{conv.lastMessagePreview || 'Без текста'}</span>
                      {conv.unreadCount > 0 ? (
                        <span className="ig-unread-badge">{conv.unreadCount}</span>
                      ) : null}
                    </div>
                  </div>
                </button>
              ))
            )}
          </div>
        </aside>

        <section className="ig-thread">
          {!selected ? (
            <div className="ig-empty">
              <AppIcon name="message" size="xl" />
              <strong>Выберите диалог слева</strong>
              <span>Здесь отображается вся переписка из Instagram Direct.</span>
            </div>
          ) : (
            <>
              <header className="ig-thread__header">
                <div className="ig-thread__peer">
                  <div className="ig-avatar">
                    {selected.avatarUrl ? <img src={selected.avatarUrl} alt="" /> : initials(selected)}
                  </div>
                  <div>
                    <div className="ig-thread__title">{displayName(selected)}</div>
                    <div className="ig-thread__meta">
                      <span>IGSID: {selected.igUserId}</span>
                      <span
                        className={`ig-window-badge ${selected.canReplyWindow ? 'is-open' : 'is-expired'}`}
                      >
                        {selected.canReplyWindow ? 'Окно ответа 24ч открыто' : 'Окно ответа 24ч истекло'}
                      </span>
                    </div>
                  </div>
                </div>
                <button type="button" className="ig-btn" onClick={handleToggleArchive}>
                  {selected.status === 'archived' ? 'Вернуть в открытые' : 'В архив'}
                </button>
              </header>

              <div className="ig-messages">
                {messages.length === 0 ? (
                  <div className="ig-empty">Нет сообщений в этом диалоге</div>
                ) : (
                  messages.map((msg) => (
                    <div key={msg.id} className={`ig-msg ig-msg--${msg.direction}`}>
                      <div className="ig-msg__bubble">
                        {msg.text ? <div>{msg.text}</div> : null}
                        {msg.attachments.length > 0 ? (
                          <div className="ig-msg__attachments">
                            {msg.attachments.map((att, idx) =>
                              att.type === 'image' && att.url ? (
                                <a key={idx} href={att.url} target="_blank" rel="noreferrer">
                                  <img className="ig-msg__image" src={att.url} alt={att.title || 'Изображение'} />
                                </a>
                              ) : (
                                <a
                                  key={idx}
                                  className="ig-msg__att-link"
                                  href={att.url || '#'}
                                  target="_blank"
                                  rel="noreferrer"
                                >
                                  [{att.type}] {att.title || 'Открыть вложение'}
                                </a>
                              ),
                            )}
                          </div>
                        ) : null}
                      </div>
                      <div className="ig-msg__meta">
                        {msg.direction === 'out'
                          ? msg.isEcho
                            ? 'Отправлено из Instagram'
                            : msg.senderName || 'Администратор'
                          : msg.senderName || 'Клиент'}{' '}
                        · {formatFullTime(msg.createdAt)}
                      </div>
                    </div>
                  ))
                )}
                <div ref={messagesEndRef} />
              </div>

              <form className="ig-composer" onSubmit={handleSendReply}>
                {configStatus && !configStatus.readyToReply ? (
                  <div className="ig-composer__notice">
                    Сейчас настроен только просмотр. Чтобы отправлять ответы в Instagram прямо из CRM, добавьте{' '}
                    <code>INSTAGRAM_ACCESS_TOKEN</code> в переменные окружения бэкенда.
                  </div>
                ) : null}
                <div className="ig-composer__row">
                  <textarea
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={
                      configStatus?.readyToReply
                        ? 'Написать ответ в Instagram Direct... (Ctrl+Enter — отправить)'
                        : 'Добавьте INSTAGRAM_ACCESS_TOKEN для отправки ответов...'
                    }
                    disabled={!configStatus?.readyToReply || sending}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                        e.preventDefault();
                        void handleSendReply(e);
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="ig-btn ig-btn--primary"
                    disabled={!configStatus?.readyToReply || sending || !draft.trim()}
                  >
                    {sending ? 'Отправка...' : 'Отправить'}
                  </button>
                </div>
              </form>
            </>
          )}
        </section>
      </div>

      {setupOpen ? (
        <div className="ig-modal-backdrop" onClick={() => setSetupOpen(false)}>
          <div className="ig-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ig-modal__header">
              <h3>Подключение Instagram Webhook</h3>
              <button type="button" className="ig-btn" onClick={() => setSetupOpen(false)}>
                Закрыть
              </button>
            </div>

            <div>
              <div style={{ fontSize: 13, fontWeight: 600, marginBottom: 6 }}>
                Callback URL для Meta for Developers:
              </div>
              <div className="ig-code-box">
                <span style={{ flex: 1 }}>{webhookFullUrl}</span>
                <button type="button" className="ig-btn" onClick={handleCopyWebhook}>
                  <AppIcon name="copy" size="xs" />
                  {copiedWebhook ? 'Скопировано' : 'Копировать'}
                </button>
              </div>
            </div>

            <div className="ig-env-list">
              <div className="ig-env-item">
                <code>INSTAGRAM_VERIFY_TOKEN</code>
                <span className={configStatus?.hasVerifyToken ? 'ig-env-ok' : 'ig-env-miss'}>
                  {configStatus?.hasVerifyToken ? 'Задан' : 'Не задан (нужен для верификации Webhook)'}
                </span>
              </div>
              <div className="ig-env-item">
                <code>INSTAGRAM_APP_SECRET</code>
                <span className={configStatus?.hasAppSecret ? 'ig-env-ok' : 'ig-env-miss'}>
                  {configStatus?.hasAppSecret ? 'Задан' : 'Не задан (рекомендуется для подписи)'}
                </span>
              </div>
              <div className="ig-env-item">
                <code>INSTAGRAM_ACCESS_TOKEN</code>
                <span className={configStatus?.hasAccessToken ? 'ig-env-ok' : 'ig-env-miss'}>
                  {configStatus?.hasAccessToken ? 'Задан' : 'Не задан (нужен для ответов и имён)'}
                </span>
              </div>
              <div className="ig-env-item">
                <code>INSTAGRAM_ACCOUNT_ID</code>
                <span className={configStatus?.hasAccountId ? 'ig-env-ok' : 'ig-env-miss'}>
                  {configStatus?.hasAccountId ? 'Задан' : 'Опционально'}
                </span>
              </div>
            </div>

            <form className="ig-test-form" onSubmit={handleTestIncoming}>
              <strong style={{ fontSize: 14 }}>Тестовое входящее сообщение</strong>
              <span style={{ fontSize: 12, color: '#64748b' }}>
                Позволяет проверить работу окна Instagram в CRM до подключения боевого Meta Webhook.
              </span>
              <input
                value={testUsername}
                onChange={(e) => setTestUsername(e.target.value)}
                placeholder="username (например, client_printcore)"
              />
              <input
                value={testFullName}
                onChange={(e) => setTestFullName(e.target.value)}
                placeholder="Имя клиента"
              />
              <textarea
                rows={3}
                value={testText}
                onChange={(e) => setTestText(e.target.value)}
                placeholder="Текст входящего сообщения"
              />
              <button type="submit" className="ig-btn ig-btn--primary" disabled={testSending || !testText.trim()}>
                {testSending ? 'Отправка...' : 'Симулировать входящее сообщение'}
              </button>
            </form>
          </div>
        </div>
      ) : null}
    </AdminPageLayout>
  );
};

export default InstagramInboxPage;
