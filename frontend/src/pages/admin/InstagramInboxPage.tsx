import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { getCurrentUser } from '../../api';
import { AdminPageLayout } from '../../components/admin/AdminPageLayout';
import { AppIcon } from '../../components/ui/AppIcon';
import {
  AiReplyConflictCheckResult,
  AiReplyExampleRecord,
  instagramApi,
  InstagramAiDraftResult,
  InstagramConfigStatus,
  InstagramConversation,
  InstagramFilterStatus,
  InstagramMessage,
} from '../../services/instagram';
import { formatWaitingSla } from './chatSla';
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

export interface InstagramHeaderControls {
  configStatus: InstagramConfigStatus | null;
  approvedExamplesCount: number;
  pendingExamplesCount: number;
  openSetup: () => void;
  openExamples: () => void;
  refresh: () => void;
}

export interface InstagramInboxPageProps {
  embedded?: boolean;
  modeSwitcher?: React.ReactNode;
  onUnreadChange?: (count: number) => void;
  onControlsReady?: (controls: InstagramHeaderControls) => void;
}

export const InstagramInboxPage: React.FC<InstagramInboxPageProps> = ({
  embedded = false,
  modeSwitcher,
  onUnreadChange,
  onControlsReady,
}) => {
  const navigate = useNavigate();

  const [roleChecked, setRoleChecked] = useState(false);
  const [canAccess, setCanAccess] = useState(false);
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
  const [aiDraftLoading, setAiDraftLoading] = useState(false);
  const [aiDraftMeta, setAiDraftMeta] = useState<Pick<InstagramAiDraftResult, 'model' | 'toolCalls' | 'warnings'> | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [lastAiDraftText, setLastAiDraftText] = useState<string | null>(null);
  const [copiedDraft, setCopiedDraft] = useState(false);
  const [savingExample, setSavingExample] = useState(false);
  const [savedExampleNotice, setSavedExampleNotice] = useState(false);

  const [examplesOpen, setExamplesOpen] = useState(false);
  const [examplesFilter, setExamplesFilter] = useState<'pending' | 'approved' | 'all'>('pending');
  const [examples, setExamples] = useState<AiReplyExampleRecord[]>([]);
  const [pendingExamplesCount, setPendingExamplesCount] = useState(0);
  const [approvedExamplesCount, setApprovedExamplesCount] = useState(0);
  const [examplesLoading, setExamplesLoading] = useState(false);
  const [checkingConflictId, setCheckingConflictId] = useState<number | 'composer' | null>(null);
  const [conflictDialog, setConflictDialog] = useState<{
    mode: 'composer' | 'approve';
    exampleId?: number;
    clientQuestion: string;
    operatorReply: string;
    result: AiReplyConflictCheckResult;
  } | null>(null);

  const [setupOpen, setSetupOpen] = useState(false);
  const [copiedWebhook, setCopiedWebhook] = useState(false);
  const [testUsername, setTestUsername] = useState('client_printcore');
  const [testFullName, setTestFullName] = useState('Анна (тест)');
  const [testText, setTestText] = useState('Здравствуйте! Сколько стоят 500 визиток 300г с матовой ламинацией?');
  const [testSending, setTestSending] = useState(false);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const pollingInFlightRef = useRef(false);
  const selectedIdRef = useRef<number | null>(null);
  const aiDraftReqSeqRef = useRef(0);
  selectedIdRef.current = selectedId;

  const selected = useMemo(
    () => conversations.find((c) => c.id === selectedId) || null,
    [conversations, selectedId],
  );
  const selectedSla = useMemo(
    () => (selected && selected.awaitingReply ? formatWaitingSla(selected.waitingSince, nowMs) : null),
    [selected, nowMs],
  );

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let active = true;
    getCurrentUser()
      .then((res) => {
        if (!active) return;
        const role = res.data?.role;
        setCanAccess(Boolean(role && role !== 'viewer'));
        setIsAdmin(role === 'admin');
        setRoleChecked(true);
      })
      .catch(() => {
        if (!active) return;
        setCanAccess(false);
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

  const loadExamples = useCallback(async (filter: 'pending' | 'approved' | 'all' = examplesFilter) => {
    setExamplesLoading(true);
    try {
      const res = await instagramApi.listReplyExamples(filter === 'all' ? undefined : filter);
      setExamples(res.items);
      setPendingExamplesCount(res.pendingCount);
      setApprovedExamplesCount(res.approvedCount);
    } catch {
      // ignore
    } finally {
      setExamplesLoading(false);
    }
  }, [examplesFilter]);

  const loadConversations = useCallback(
    async (silent = false) => {
      if (!canAccess) return;
      try {
        const data = await instagramApi.listConversations(statusFilter, search);
        setConversations(data.conversations);
        setUnreadTotal(data.unreadTotal);
        onUnreadChange?.(data.unreadTotal);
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
    [canAccess, onUnreadChange, search, statusFilter],
  );

  const loadThread = useCallback(
    async (convId: number, silent = false) => {
      if (!canAccess) return;
      try {
        const data = await instagramApi.getConversation(convId);
        // Не перезаписываем сообщения, если пользователь уже переключился на другой диалог
        if (selectedIdRef.current === convId) {
          setMessages(data.messages);
        }
        setConversations((prev) =>
          prev.map((item) => (item.id === data.conversation.id ? { ...item, ...data.conversation } : item)),
        );
        if (!silent && selectedIdRef.current === convId) setError(null);
      } catch (err) {
        if (!silent && selectedIdRef.current === convId) {
          setError(err instanceof Error ? err.message : 'Не удалось загрузить сообщения');
        }
      }
    },
    [canAccess],
  );

  useEffect(() => {
    if (!roleChecked || !isAdmin) return;
    void loadConfig();
    void loadExamples('pending');
  }, [roleChecked, isAdmin, loadConfig, loadExamples]);

  useEffect(() => {
    if (!roleChecked || !canAccess) return;
    setLoading(true);
    void loadConversations(false);
  }, [roleChecked, canAccess, loadConversations]);

  useEffect(() => {
    // При переключении на другой диалог полностью сбрасываем черновик и AI-состояние предыдущего чата
    aiDraftReqSeqRef.current += 1;
    setDraft('');
    setAiDraftMeta(null);
    setLastAiDraftText(null);
    setAiDraftLoading(false);
    setCopiedDraft(false);
    setSavedExampleNotice(false);
    if (!selectedId || !canAccess) {
      setMessages([]);
      return;
    }
    setMessages([]);
    void loadThread(selectedId, false);
  }, [selectedId, canAccess, loadThread]);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages.length, selectedId]);

  // Фоновое обновление каждые 3 секунды (без перезагрузки страницы и потери черновика)
  useEffect(() => {
    if (!roleChecked || !canAccess) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== 'visible' || pollingInFlightRef.current) return;
      pollingInFlightRef.current = true;
      const tasks: Promise<unknown>[] = [loadConversations(true)];
      if (selectedId) {
        tasks.push(loadThread(selectedId, true));
      }
      void Promise.allSettled(tasks).finally(() => {
        pollingInFlightRef.current = false;
      });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [roleChecked, canAccess, loadConversations, loadThread, selectedId]);

  const handleSendReply = async (event: FormEvent) => {
    event.preventDefault();
    if (!selected || !draft.trim() || sending) return;
    const targetConvId = selected.id;
    const sentText = draft.trim();
    const prevAiDraft = lastAiDraftText || undefined;
    setSending(true);
    setError(null);
    try {
      const res = await instagramApi.sendMessage(targetConvId, sentText, prevAiDraft);
      if (selectedIdRef.current === targetConvId) {
        setDraft('');
        setAiDraftMeta(null);
        setLastAiDraftText(null);
        setMessages((prev) =>
          prev.some((m) => m.id === res.message.id)
            ? prev.map((m) => (m.id === res.message.id ? res.message : m))
            : [...prev, res.message],
        );
      }
      if (prevAiDraft && prevAiDraft.trim() !== sentText) {
        void loadExamples(examplesFilter);
      }
      setConversations((prev) =>
        prev.map((c) => (c.id === res.conversation.id ? res.conversation : c)),
      );
    } catch (err) {
      if (selectedIdRef.current === targetConvId) {
        setError(err instanceof Error ? err.message : 'Не удалось отправить сообщение');
      }
    } finally {
      setSending(false);
    }
  };

  const handleGenerateAiDraft = async () => {
    if (!selected || aiDraftLoading || messages.length === 0) return;
    const targetConvId = selected.id;
    const reqSeq = ++aiDraftReqSeqRef.current;
    setAiDraftLoading(true);
    setError(null);
    try {
      const res = await instagramApi.generateAiDraft(targetConvId);
      // Игнорируем устаревший ответ AI, если пользователь уже переключился на другого клиента
      if (selectedIdRef.current !== targetConvId || aiDraftReqSeqRef.current !== reqSeq) return;
      setDraft(res.reply);
      setLastAiDraftText(res.reply);
      setAiDraftMeta({ model: res.model, toolCalls: res.toolCalls || [], warnings: res.warnings || [] });
    } catch (err) {
      if (selectedIdRef.current !== targetConvId || aiDraftReqSeqRef.current !== reqSeq) return;
      setError(err instanceof Error ? err.message : 'Не удалось сгенерировать черновик AI');
    } finally {
      if (aiDraftReqSeqRef.current === reqSeq) {
        setAiDraftLoading(false);
      }
    }
  };

  const handleCopyDraft = async () => {
    if (!draft.trim()) return;
    try {
      await navigator.clipboard.writeText(draft.trim());
      setCopiedDraft(true);
      window.setTimeout(() => setCopiedDraft(false), 2000);
    } catch {
      // ignore
    }
  };

  const commitSaveAsExample = async (replaceIds?: number[]) => {
    if (!selected || !draft.trim()) return;
    const lastClientMsg = [...messages].reverse().find((m) => m.direction === 'in' && m.text?.trim());
    if (!lastClientMsg?.text?.trim()) return;
    setSavingExample(true);
    setError(null);
    try {
      await instagramApi.saveReplyExample({
        conversationId: selected.id,
        clientQuestion: lastClientMsg.text.trim(),
        aiDraft: lastAiDraftText,
        operatorReply: draft.trim(),
        category: 'Одобренный ответ',
        status: 'approved',
        replaceIds,
      });
      setConflictDialog(null);
      setSavedExampleNotice(true);
      window.setTimeout(() => setSavedExampleNotice(false), 2500);
      void loadExamples(examplesFilter);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось сохранить эталон');
    } finally {
      setSavingExample(false);
    }
  };

  const handleSaveAsExample = async () => {
    if (!selected || !draft.trim() || savingExample || checkingConflictId !== null) return;
    const lastClientMsg = [...messages].reverse().find((m) => m.direction === 'in' && m.text?.trim());
    if (!lastClientMsg?.text?.trim()) {
      setError('В диалоге нет текстового вопроса клиента для сохранения эталона');
      return;
    }
    setCheckingConflictId('composer');
    setError(null);
    try {
      const check = await instagramApi.checkReplyExampleConflicts({
        clientQuestion: lastClientMsg.text.trim(),
        operatorReply: draft.trim(),
        category: 'Одобренный ответ',
      });
      if (check.hasConflict) {
        setConflictDialog({
          mode: 'composer',
          clientQuestion: lastClientMsg.text.trim(),
          operatorReply: draft.trim(),
          result: check,
        });
        return;
      }
      await commitSaveAsExample();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось проверить эталон на конфликты');
    } finally {
      setCheckingConflictId(null);
    }
  };

  const handleModerateExample = async (
    ex: AiReplyExampleRecord,
    status: 'approved' | 'rejected',
    skipConflictCheck = false,
    replaceIds?: number[],
  ) => {
    setError(null);
    if (status === 'approved' && !skipConflictCheck) {
      setCheckingConflictId(ex.id);
      try {
        const check = await instagramApi.checkReplyExampleConflicts({
          excludeId: ex.id,
          clientQuestion: ex.clientQuestion,
          operatorReply: ex.operatorReply,
          category: ex.category,
        });
        if (check.hasConflict) {
          setConflictDialog({
            mode: 'approve',
            exampleId: ex.id,
            clientQuestion: ex.clientQuestion,
            operatorReply: ex.operatorReply,
            result: check,
          });
          return;
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось проверить противоречия');
        return;
      } finally {
        setCheckingConflictId(null);
      }
    }

    try {
      await instagramApi.updateReplyExample(ex.id, { status, replaceIds });
      setConflictDialog(null);
      await loadExamples(examplesFilter);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось обновить статус эталона');
    }
  };

  const handleDeleteExample = async (id: number) => {
    try {
      await instagramApi.deleteReplyExample(id);
      await loadExamples(examplesFilter);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить эталон');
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

  const refreshAll = useCallback(() => {
    void loadConversations(false);
    if (selectedId) void loadThread(selectedId, false);
  }, [loadConversations, loadThread, selectedId]);

  const openExamplesModal = useCallback(() => {
    setExamplesOpen(true);
    void loadExamples(examplesFilter);
  }, [examplesFilter, loadExamples]);

  useEffect(() => {
    onControlsReady?.({
      configStatus,
      approvedExamplesCount,
      pendingExamplesCount,
      openSetup: () => setSetupOpen(true),
      openExamples: openExamplesModal,
      refresh: refreshAll,
    });
  }, [
    approvedExamplesCount,
    configStatus,
    onControlsReady,
    openExamplesModal,
    pendingExamplesCount,
    refreshAll,
  ]);

  if (!roleChecked) {
    return <div className="loading-overlay">Проверка прав доступа...</div>;
  }

  if (!canAccess) {
    return (
      <AdminPageLayout
        title="Instagram Direct"
        description="Раздел недоступен для наблюдателей."
        icon={<AppIcon name="shield" size="lg" />}
        onBack={() => navigate('/')}
        backLabel="← В рабочее место"
      >
        <div className="ig-empty">
          <AppIcon name="shield" size="xl" />
          <strong>Доступ ограничен</strong>
          <span>Просмотр и ответы в Instagram недоступны для роли наблюдателя.</span>
        </div>
      </AdminPageLayout>
    );
  }

  const content = (
    <>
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
          {modeSwitcher}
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
              conversations.map((conv) => {
                const sla = conv.awaitingReply ? formatWaitingSla(conv.waitingSince, nowMs) : null;
                const slaClass = sla?.level === 'critical'
                  ? ' is-sla-critical'
                  : sla?.level === 'warning'
                    ? ' is-sla-warning'
                    : '';
                return (
                  <button
                    key={conv.id}
                    type="button"
                    className={`ig-conv-row${conv.awaitingReply ? ' is-waiting' : ''}${slaClass}${conv.id === selectedId ? ' is-selected' : ''}`}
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
                        <span className="ig-conv-badges">
                          {sla ? (
                            <span
                              className={`ig-sla-badge is-${sla.level}`}
                              title="Время ожидания ответа клиента"
                            >
                              {sla.label}
                            </span>
                          ) : null}
                          {conv.unreadCount > 0 ? (
                            <span className="ig-unread-badge">{conv.unreadCount}</span>
                          ) : null}
                        </span>
                      </div>
                    </div>
                  </button>
                );
              })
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
                      {selectedSla ? (
                        <span
                          className={`ig-sla-badge is-${selectedSla.level}`}
                          title="Время ожидания ответа клиента"
                        >
                          {selectedSla.label}
                        </span>
                      ) : null}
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
                            {msg.attachments.map((att, idx) => {
                              const isVisual =
                                Boolean(att.url) &&
                                ['image', 'ig_story', 'story_reply', 'story_mention', 'share'].includes(
                                  String(att.type || '').toLowerCase(),
                                );
                              return (
                                <InstagramAttachmentView
                                  key={idx}
                                  type={att.type}
                                  url={att.url}
                                  title={att.title}
                                  tryImage={isVisual}
                                />
                              );
                            })}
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
                {isAdmin && configStatus && !configStatus.readyToReply ? (
                  <div className="ig-composer__notice">
                    Сейчас настроен только просмотр. Вы можете сгенерировать и скопировать черновик AI, а чтобы отправлять ответы прямо из CRM — добавьте{' '}
                    <code>INSTAGRAM_ACCESS_TOKEN</code> в переменные окружения бэкенда.
                  </div>
                ) : null}
                {aiDraftMeta?.warnings && aiDraftMeta.warnings.length > 0 ? (
                  <div
                    className={`ig-ai-warnings${aiDraftMeta.warnings.some((w) => w.severity === 'high') ? ' is-high' : ' is-medium'}`}
                    role="alert"
                  >
                    <div className="ig-ai-warnings__title">
                      <AppIcon name="warning" size="xs" />
                      <span>Проверьте черновик AI перед отправкой ({aiDraftMeta.warnings.length})</span>
                    </div>
                    <ul className="ig-ai-warnings__list">
                      {aiDraftMeta.warnings.map((w, i) => (
                        <li key={`${w.code}-${i}`} className={`ig-ai-warnings__item is-${w.severity}`}>
                          {w.message}
                        </li>
                      ))}
                    </ul>
                  </div>
                ) : null}
                <div className="ig-composer__row">
                  <textarea
                    rows={4}
                    value={draft}
                    onChange={(e) => setDraft(e.target.value)}
                    placeholder={
                      !isAdmin || configStatus?.readyToReply
                        ? 'Написать ответ в Instagram Direct... (Ctrl+Enter — отправить)'
                        : 'Нажмите «Черновик ответа AI», отредактируйте и скопируйте ответ...'
                    }
                    disabled={sending || aiDraftLoading}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && (!isAdmin || configStatus?.readyToReply)) {
                        e.preventDefault();
                        void handleSendReply(e);
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="ig-btn ig-btn--primary"
                    disabled={(isAdmin && !configStatus?.readyToReply) || sending || aiDraftLoading || !draft.trim()}
                  >
                    {sending ? 'Отправка...' : 'Отправить'}
                  </button>
                </div>
                <div className="ig-composer__toolbar">
                  <button
                    type="button"
                    className="ig-btn ig-btn--ai"
                    onClick={handleGenerateAiDraft}
                    disabled={aiDraftLoading || messages.length === 0}
                    title="Сгенерировать готовый короткий ответ клиенту с актуальным расчётом из CRM"
                  >
                    <AppIcon name="sparkles" size="xs" />
                    {aiDraftLoading ? 'AI готовит черновик...' : 'Черновик ответа AI'}
                  </button>
                  {draft.trim() ? (
                    <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                      {isAdmin ? (
                        <button
                          type="button"
                          className="ig-btn"
                          onClick={handleSaveAsExample}
                          disabled={savingExample || checkingConflictId !== null}
                          title="Проверить на противоречия и сохранить ответ как одобренный эталон для AI"
                        >
                          <AppIcon name="check" size="xs" />
                          {checkingConflictId === 'composer'
                            ? 'Проверка конфликтов...'
                            : savedExampleNotice
                              ? 'Сохранено в эталоны'
                              : savingExample
                                ? 'Сохранение...'
                                : 'В эталоны AI'}
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ig-btn"
                        onClick={handleCopyDraft}
                        title="Скопировать текст ответа в буфер обмена"
                      >
                        <AppIcon name="copy" size="xs" />
                        {copiedDraft ? 'Скопировано' : 'Копировать'}
                      </button>
                    </div>
                  ) : null}
                </div>
                {aiDraftMeta ? (
                  <div className="ig-ai-meta">
                    <strong>AI ({aiDraftMeta.model}):</strong>
                    {aiDraftMeta.toolCalls.length > 0 ? (
                      aiDraftMeta.toolCalls.map((tc, i) => (
                        <span key={`${tc.name}-${i}`} className="ig-ai-meta__chip" title={tc.name}>
                          {tc.summary || tc.name}
                        </span>
                      ))
                    ) : (
                      <span>без обращения к калькулятору</span>
                    )}
                    <button
                      type="button"
                      className="ig-ai-meta__close"
                      onClick={() => setAiDraftMeta(null)}
                      title="Скрыть детали"
                    >
                      ✕
                    </button>
                  </div>
                ) : null}
              </form>
            </>
          )}
        </section>
      </div>

      {examplesOpen ? (
        <div className="ig-modal-backdrop" onClick={() => setExamplesOpen(false)}>
          <div className="ig-modal ig-modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="ig-modal__header">
              <h3>Эталоны и правки AI-бота</h3>
              <button type="button" className="ig-btn" onClick={() => setExamplesOpen(false)}>
                Закрыть
              </button>
            </div>
            <div style={{ fontSize: 12, color: '#64748b' }}>
              Когда оператор правит черновик AI перед отправкой, правка попадает в «На проверке». После нажатия «Одобрить» бот сразу начинает учитывать её в будущих ответах (конкретные цены автоматически заменяются на <code>[цена из CRM]</code>).
            </div>
            <div className="ig-tabs">
              {(
                [
                  { id: 'pending', label: `На проверке (${pendingExamplesCount})` },
                  { id: 'approved', label: `Одобренные (${approvedExamplesCount})` },
                  { id: 'all', label: 'Все' },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  className={`ig-tab${examplesFilter === tab.id ? ' is-active' : ''}`}
                  onClick={() => {
                    setExamplesFilter(tab.id);
                    void loadExamples(tab.id);
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
            {examplesLoading ? (
              <div className="ig-empty">Загрузка эталонов...</div>
            ) : examples.length === 0 ? (
              <div className="ig-empty">Пока нет записей в этом разделе.</div>
            ) : (
              <div className="ig-examples-list">
                {examples.map((ex) => (
                  <div key={ex.id} className="ig-example-card">
                    <div className="ig-example-card__head">
                      <strong>#{ex.id} · {ex.category}</strong>
                      <span className={`ig-example-status is-${ex.status}`}>
                        {ex.status === 'approved' ? 'Одобрено' : ex.status === 'rejected' ? 'Отклонено' : 'На проверке'}
                      </span>
                    </div>
                    <div className="ig-example-block">
                      <span className="ig-example-label">Вопрос клиента:</span>
                      <div>{ex.clientQuestion}</div>
                    </div>
                    {ex.aiDraft ? (
                      <div className="ig-example-block is-muted">
                        <span className="ig-example-label">Было у AI:</span>
                        <div>{ex.aiDraft}</div>
                      </div>
                    ) : null}
                    <div className="ig-example-block is-good">
                      <span className="ig-example-label">Эталон для AI (цены замаскированы):</span>
                      <div>{ex.sanitizedReply}</div>
                    </div>
                    <div className="ig-example-actions">
                      {ex.status !== 'approved' ? (
                        <button
                          type="button"
                          className="ig-btn ig-btn--primary"
                          disabled={checkingConflictId === ex.id}
                          onClick={() => void handleModerateExample(ex, 'approved')}
                        >
                          {checkingConflictId === ex.id ? 'Проверка конфликтов...' : 'Одобрить для AI'}
                        </button>
                      ) : null}
                      {ex.status === 'pending' ? (
                        <button
                          type="button"
                          className="ig-btn"
                          onClick={() => void handleModerateExample(ex, 'rejected', true)}
                        >
                          Отклонить
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className="ig-btn"
                        onClick={() => void handleDeleteExample(ex.id)}
                      >
                        Удалить
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : null}

      {conflictDialog ? (
        <div className="ig-modal-backdrop" onClick={() => setConflictDialog(null)}>
          <div className="ig-modal ig-modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="ig-modal__header">
              <h3>Обнаружены противоречия с существующими эталонами</h3>
              <button type="button" className="ig-btn" onClick={() => setConflictDialog(null)}>
                Закрыть
              </button>
            </div>
            <div className="ig-conflict-list">
              {conflictDialog.result.conflicts.map((c, idx) => (
                <div key={`${c.targetId}-${idx}`} className={`ig-conflict-item is-${c.severity}`}>
                  <div className="ig-conflict-item__title">
                    <strong>{c.targetTitle}</strong>
                    <span className={`ig-conflict-badge is-${c.severity}`}>
                      {c.severity === 'high' ? 'Сильный конфликт' : 'Замечание'}
                    </span>
                  </div>
                  <div>{c.reason}</div>
                  {c.suggestion ? (
                    <div className="ig-conflict-item__suggestion">Рекомендация: {c.suggestion}</div>
                  ) : null}
                </div>
              ))}
            </div>
            <div className="ig-example-actions">
              {(() => {
                const dbIds = Array.from(
                  new Set(
                    conflictDialog.result.conflicts
                      .map((c) => c.targetDbId)
                      .filter((id): id is number => id != null && id > 0),
                  ),
                );
                return dbIds.length > 0 ? (
                  <button
                    type="button"
                    className="ig-btn ig-btn--primary"
                    onClick={() => {
                      if (conflictDialog.mode === 'composer') {
                        void commitSaveAsExample(dbIds);
                      } else if (conflictDialog.exampleId) {
                        const target = examples.find((e) => e.id === conflictDialog.exampleId);
                        if (target) void handleModerateExample(target, 'approved', true, dbIds);
                      }
                    }}
                  >
                    Одобрить новый и заменить старый ({dbIds.length})
                  </button>
                ) : null;
              })()}
              <button
                type="button"
                className="ig-btn"
                onClick={() => {
                  if (conflictDialog.mode === 'composer') {
                    void commitSaveAsExample();
                  } else if (conflictDialog.exampleId) {
                    const target = examples.find((e) => e.id === conflictDialog.exampleId);
                    if (target) void handleModerateExample(target, 'approved', true);
                  }
                }}
              >
                Одобрить всё равно
              </button>
              <button type="button" className="ig-btn" onClick={() => setConflictDialog(null)}>
                Отмена (исправлю текст)
              </button>
            </div>
          </div>
        </div>
      ) : null}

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
    </>
  );

  if (embedded) {
    return <div className="ig-panel">{content}</div>;
  }

  return (
    <AdminPageLayout
      title="Instagram Direct"
      description="Входящие сообщения Instagram аккаунта (только администраторы)."
      icon={<AppIcon name="camera" size="lg" />}
      backTo="/"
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
            onClick={openExamplesModal}
            title="Правки операторов и одобренные эталоны для обучения AI-бота"
          >
            <AppIcon name="sparkles" size="xs" />
            Эталоны AI ({approvedExamplesCount})
            {pendingExamplesCount > 0 ? (
              <span className="ig-unread-badge">{pendingExamplesCount}</span>
            ) : null}
          </button>
          <button
            type="button"
            className="ig-btn"
            onClick={refreshAll}
            title="Обновить список"
          >
            <AppIcon name="refresh" size="xs" />
            Обновить
          </button>
        </div>
      }
    >
      {content}
    </AdminPageLayout>
  );
};

const InstagramAttachmentView: React.FC<{
  type: string;
  url: string;
  title?: string | null;
  tryImage: boolean;
}> = ({ type, url, title, tryImage }) => {
  const [imgFailed, setImgFailed] = useState(false);

  if (tryImage && url && !imgFailed) {
    return (
      <a href={url} target="_blank" rel="noreferrer">
        <img
          className="ig-msg__image"
          src={url}
          alt={title || type || 'Изображение'}
          loading="lazy"
          onError={() => setImgFailed(true)}
        />
      </a>
    );
  }

  return (
    <a
      className="ig-msg__att-link"
      href={url || '#'}
      target="_blank"
      rel="noreferrer"
    >
      [{type}] {title || 'Открыть вложение'}
    </a>
  );
};

export default InstagramInboxPage;
