import React, { FormEvent, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { AdminPageLayout } from '../../components/admin/AdminPageLayout';
import { AppIcon } from '../../components/ui/AppIcon';
import {
  ChatAttachment,
  ChatFilter,
  ChatOperator,
  ChatPresenceEntry,
  OperatorConversation,
  OperatorMessage,
  ReplyScript,
  supportChatsApi,
  TelegramAccountOption,
} from '../../services/supportChats';
import {
  AiReplyConflictCheckResult,
  AiReplyExampleRecord,
  instagramApi,
  InstagramAiDraftResult,
} from '../../services/instagram';
import { InstagramHeaderControls, InstagramInboxPage } from './InstagramInboxPage';
import { formatWaitingSla } from './chatSla';
import './ChatsPage.css';

const FILTERS: Array<{ id: ChatFilter; label: string }> = [
  { id: 'unassigned', label: 'Не взятые' },
  { id: 'unanswered', label: 'Без ответа' },
  { id: 'mine', label: 'Мои' },
  { id: 'open', label: 'Открытые' },
  { id: 'closed', label: 'Закрытые' },
];

function initials(name: string): string {
  const parts = name.trim().split(/\s+/).slice(0, 2);
  const letters = parts.map((part) => part[0] || '').join('');
  return (letters || name.slice(0, 2) || 'К').toUpperCase();
}

function avatarTone(name: string): string {
  const code = name.split('').reduce((sum, char) => sum + char.charCodeAt(0), 0);
  return ['', 'warm', 'green'][code % 3];
}

function formatStamp(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric',
    month: 'short',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date);
}

function formatListTime(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  const now = new Date();
  if (date.toDateString() === now.toDateString()) {
    return new Intl.DateTimeFormat('ru-RU', { hour: '2-digit', minute: '2-digit' }).format(date);
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return 'вчера';
  return new Intl.DateTimeFormat('ru-RU', { day: 'numeric', month: 'short' }).format(date);
}

function channelMark(chat: OperatorConversation): string {
  if (chat.channel === 'staff') return 'Команда';
  if (chat.channel === 'telegram') return chat.telegramAccountLabel || 'Telegram';
  return 'Сайт';
}

function shortPersonName(raw?: string | null): string {
  const parts = String(raw || '').trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return 'сотрудник';
  if (parts.length === 1) return parts[0];
  // In CRM names are usually "Фамилия Имя Отчество"
  if (parts.length >= 3) {
    return `${parts[1]} ${parts[0][0]}.`;
  }
  return `${parts[0]} ${parts[1][0]}.`;
}

function assignment(chat: OperatorConversation): { text: string; tone: string } {
  if (chat.channel === 'staff') {
    if (chat.operatorUnread > 0) return { text: 'Новое', tone: 'waiting' };
    return { text: 'Команда', tone: 'mine' };
  }
  if (chat.status === 'closed') return { text: 'Закрыт', tone: 'closed' };
  if (!chat.assignedUserId) {
    return { text: chat.awaitingReply ? 'Не взят · ждёт' : 'Не взят', tone: 'free' };
  }
  const owner = chat.mine ? 'Вы' : shortPersonName(chat.assignedUserName);
  if (chat.awaitingReply) {
    return { text: `${owner} · ждёт ответ`, tone: chat.mine ? 'mine-wait' : 'waiting' };
  }
  return { text: owner, tone: chat.mine ? 'mine' : 'held' };
}

function applyScript(body: string, chat: OperatorConversation): string {
  const name = chat.customerName || 'клиент';
  const phone = chat.customerPhone || 'без телефона';
  const order = chat.orderRef || chat.crmOrderNumber || 'без номера';
  const topic = chat.topicLabel || 'обращение';
  return body
    .replace(/\{имя\}/g, name)
    .replace(/\{телефон\}/g, phone)
    .replace(/\{номер_заказа\}/g, order)
    .replace(/\{заказ\}/g, order)
    .replace(/\{тема\}/g, topic);
}

function scriptPreview(body: string): string {
  const line = body.replace(/\s+/g, ' ').trim();
  return line || 'Пустой ответ';
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '';
  if (bytes < 1024) return `${bytes} Б`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} КБ`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}

function isAutoAttachmentLabel(message: OperatorMessage): boolean {
  if (!message.attachment || !message.text) return false;
  return (
    message.text.startsWith('[Фото] ')
    || message.text.startsWith('[Файл] ')
    || message.text.startsWith('[Видео] ')
    || message.text.startsWith('[Аудио] ')
    || message.text.startsWith('[Вложение:')
  );
}

interface MessageGroup {
  key: string;
  direction: 'in' | 'out' | 'note';
  operatorName: string | null;
  startedAt: string;
  endedAt: string;
  messages: OperatorMessage[];
}

const MESSAGE_GROUP_WINDOW_MS = 90 * 1000;

function groupMessages(messages: OperatorMessage[]): MessageGroup[] {
  const groups: MessageGroup[] = [];
  for (const msg of messages) {
    const prev = groups[groups.length - 1];
    const msgTime = Date.parse(msg.createdAt);
    const prevTime = prev ? Date.parse(prev.endedAt) : NaN;
    const withinWindow =
      Number.isFinite(msgTime) && Number.isFinite(prevTime)
        ? Math.abs(msgTime - prevTime) <= MESSAGE_GROUP_WINDOW_MS
        : false;
    const canGroup =
      prev
      && msg.direction !== 'note'
      && prev.direction === msg.direction
      && (msg.direction !== 'out' || prev.operatorName === msg.operatorName)
      && withinWindow;

    if (canGroup) {
      prev.messages.push(msg);
      prev.endedAt = msg.createdAt;
    } else {
      groups.push({
        key: msg.id,
        direction: msg.direction,
        operatorName: msg.operatorName,
        startedAt: msg.createdAt,
        endedAt: msg.createdAt,
        messages: [msg],
      });
    }
  }
  return groups;
}

const ChatAvatar: React.FC<{ name: string; avatarUrl?: string | null }> = ({ name, avatarUrl }) => {
  const [broken, setBroken] = useState(false);
  const resolved = !broken ? supportChatsApi.resolveAvatarUrl(avatarUrl) : null;
  useEffect(() => {
    setBroken(false);
  }, [avatarUrl]);
  return (
    <span className={`chats-ava ${avatarTone(name)}`}>
      {resolved ? (
        <img
          className="chats-ava-img"
          src={resolved}
          alt=""
          loading="lazy"
          onError={() => setBroken(true)}
        />
      ) : (
        initials(name)
      )}
    </span>
  );
};

const ChatAttachmentView: React.FC<{ attachment: ChatAttachment }> = ({ attachment }) => {
  const isImage = attachment.mimeType.startsWith('image/');
  const isAudio = attachment.mimeType.startsWith('audio/') || /\.(ogg|oga|opus|mp3|wav|m4a)$/i.test(attachment.name || '');
  const isPdf = attachment.mimeType === 'application/pdf' || /\.pdf$/i.test(attachment.name || '');
  const [blobUrl, setBlobUrl] = useState<string | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [pdfPreviewUrl, setPdfPreviewUrl] = useState<string | null>(null);
  const [pdfLoading, setPdfLoading] = useState(false);
  const [downloading, setDownloading] = useState(false);

  useEffect(() => {
    if (!isImage) return;
    let active = true;
    let objectUrl: string | null = null;
    supportChatsApi.fetchAttachmentBlob(attachment.url)
      .then((blob) => {
        if (!active) return;
        objectUrl = URL.createObjectURL(blob);
        setBlobUrl(objectUrl);
      })
      .catch(() => {
        // Fallback to download card below if preview fails
      });
    return () => {
      active = false;
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [attachment.url, isImage]);

  useEffect(() => {
    if (!isAudio) return;
    let active = true;
    supportChatsApi.getAttachmentDownloadUrl(attachment.fileName)
      .then((url) => {
        if (!active) return;
        setAudioUrl(`${url}${url.includes('?') ? '&' : '?'}inline=1`);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [attachment.fileName, isAudio]);

  useEffect(() => {
    if (!pdfPreviewUrl) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setPdfPreviewUrl(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pdfPreviewUrl]);

  const handleDownload = async () => {
    if (downloading) return;
    setDownloading(true);
    try {
      const downloadUrl = await supportChatsApi.getAttachmentDownloadUrl(attachment.fileName);
      const a = document.createElement('a');
      a.href = downloadUrl;
      a.download = attachment.name || 'file';
      a.rel = 'noopener';
      document.body.appendChild(a);
      a.click();
      a.remove();
    } finally {
      setDownloading(false);
    }
  };

  const handleOpenPdfPreview = async () => {
    if (pdfLoading) return;
    setPdfLoading(true);
    try {
      const url = await supportChatsApi.getAttachmentDownloadUrl(attachment.fileName);
      setPdfPreviewUrl(`${url}${url.includes('?') ? '&' : '?'}inline=1`);
    } finally {
      setPdfLoading(false);
    }
  };

  if (isImage && blobUrl) {
    return (
      <div className="chats-att">
        <a href={blobUrl} target="_blank" rel="noreferrer" title={attachment.name}>
          <img className="chats-att-img" src={blobUrl} alt={attachment.name} />
        </a>
      </div>
    );
  }

  if (isAudio) {
    return (
      <div className="chats-att chats-att-audio-wrap">
        {audioUrl ? (
          <audio className="chats-att-audio" controls preload="metadata" src={audioUrl} />
        ) : (
          <span className="chats-att-size">Загрузка аудио...</span>
        )}
        <button type="button" className="chats-att-dl-link" onClick={() => void handleDownload()} disabled={downloading}>
          {attachment.name || 'Голосовое'} {attachment.size ? `(${formatFileSize(attachment.size)})` : ''}
        </button>
      </div>
    );
  }

  return (
    <div className="chats-att">
      <div className="chats-att-file-row">
        <button type="button" className="chats-att-file" onClick={() => void handleDownload()} disabled={downloading}>
          <span className="chats-att-icon" aria-hidden="true">
            <AppIcon name={isImage ? 'image' : 'document'} size="xs" />
          </span>
          <span className="chats-att-meta">
            <span className="chats-att-name">{attachment.name}</span>
            <span className="chats-att-size">
              {downloading ? 'Загрузка...' : (formatFileSize(attachment.size) || 'Скачать файл')}
            </span>
          </span>
        </button>
        {isPdf && (
          <button
            type="button"
            className="chats-btn chats-att-preview-btn"
            onClick={() => void handleOpenPdfPreview()}
            disabled={pdfLoading}
            title="Открыть PDF в окне предпросмотра"
          >
            {pdfLoading ? '...' : 'Открыть'}
          </button>
        )}
      </div>
      {pdfPreviewUrl && (
        <div
          className="chats-modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-label={`Предпросмотр ${attachment.name}`}
          onClick={() => setPdfPreviewUrl(null)}
        >
          <div className="chats-pdf-modal" onClick={(e) => e.stopPropagation()}>
            <div className="chats-notes-modal-head">
              <strong>{attachment.name}</strong>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <a
                  href={pdfPreviewUrl}
                  target="_blank"
                  rel="noreferrer"
                  className="chats-btn"
                >
                  В новой вкладке
                </a>
                <button
                  type="button"
                  className="chats-btn"
                  onClick={() => void handleDownload()}
                  disabled={downloading}
                >
                  Скачать
                </button>
                <button
                  type="button"
                  className="chats-btn"
                  onClick={() => setPdfPreviewUrl(null)}
                  aria-label="Закрыть предпросмотр"
                >
                  <AppIcon name="x" size="xs" />
                </button>
              </div>
            </div>
            <iframe className="chats-pdf-frame" src={pdfPreviewUrl} title={attachment.name} />
          </div>
        </div>
      )}
    </div>
  );
};

export const ChatsPage: React.FC = () => {
  const [searchParams] = useSearchParams();
  const requestedId = searchParams.get('chat');
  const [mode, setMode] = useState<'site' | 'telegram' | 'team' | 'instagram'>(() => {
    const m = searchParams.get('mode');
    if (m === 'telegram' || m === 'team' || m === 'instagram') return m;
    return 'site';
  });
  const [instagramUnread, setInstagramUnread] = useState(0);
  const [igControls, setIgControls] = useState<InstagramHeaderControls | null>(null);
  const [filter, setFilter] = useState<ChatFilter>('open');
  const [tgAccounts, setTgAccounts] = useState<TelegramAccountOption[]>([]);
  const [tgAccountFilter, setTgAccountFilter] = useState<string>('');
  const [searchInput, setSearchInput] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const [composerMode, setComposerMode] = useState<'reply' | 'note'>('reply');
  const [notesModalOpen, setNotesModalOpen] = useState(false);
  const [liveConnected, setLiveConnected] = useState(false);
  const [soundMuted, setSoundMuted] = useState<boolean>(() => {
    try { return localStorage.getItem('chats_sound_muted') === '1'; } catch { return false; }
  });
  const soundMutedRef = useRef(soundMuted);
  useEffect(() => {
    soundMutedRef.current = soundMuted;
    try { localStorage.setItem('chats_sound_muted', soundMuted ? '1' : '0'); } catch {}
  }, [soundMuted]);
  const [writeTo, setWriteTo] = useState<number | ''>('');
  const [conversations, setConversations] = useState<OperatorConversation[]>([]);
  const [listHasMore, setListHasMore] = useState(false);
  const [listNextOffset, setListNextOffset] = useState<number | null>(null);
  const [loadingMoreList, setLoadingMoreList] = useState(false);
  const [unassignedCount, setUnassignedCount] = useState(0);
  const [unansweredCount, setUnansweredCount] = useState(0);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mobileThread, setMobileThread] = useState(false);
  const [messages, setMessages] = useState<OperatorMessage[]>([]);
  const [hasMoreMessages, setHasMoreMessages] = useState(false);
  const [oldestMessageId, setOldestMessageId] = useState<string | null>(null);
  const [loadingOlderMessages, setLoadingOlderMessages] = useState(false);
  const [diskStats, setDiskStats] = useState<{ filesCount: number; totalBytes: number; retentionDays: number } | null>(null);
  const [cleaningDisk, setCleaningDisk] = useState(false);
  const [presence, setPresence] = useState<ChatPresenceEntry[]>([]);
  const lastTypingPingRef = useRef(0);
  const [operators, setOperators] = useState<ChatOperator[]>([]);
  const [scripts, setScripts] = useState<ReplyScript[]>([]);
  const [me, setMe] = useState<{ id: number; name: string; role: string } | null>(null);
  const [draft, setDraft] = useState('');
  const [pendingFile, setPendingFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [inserted, setInserted] = useState<string | null>(null);
  const [transferTo, setTransferTo] = useState<number | ''>('');
  const [loading, setLoading] = useState(true);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailScrollTick, setDetailScrollTick] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [scriptsOpen, setScriptsOpen] = useState(false);
  const [closeArmed, setCloseArmed] = useState(false);
  const [newTitle, setNewTitle] = useState('');
  const [newBody, setNewBody] = useState('');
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
  const logRef = useRef<HTMLDivElement>(null);
  const sendingRef = useRef(false);
  const inFlightListRef = useRef(false);
  const inFlightDetailRef = useRef(false);
  const detailReqSeqRef = useRef(0);
  const lastSelectedIdRef = useRef<string | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  const aiDraftReqSeqRef = useRef(0);
  selectedIdRef.current = selectedId;

  const isAdmin = me?.role === 'admin';
  const canUseChannels = Boolean(me && me.role !== 'viewer');
  const isCustomerMode = mode === 'site' || mode === 'telegram';
  const selected = conversations.find((item) => item.id === selectedId) || null;
  const selectedSla = useMemo(
    () => (selected && selected.channel !== 'staff' && selected.awaitingReply
      ? formatWaitingSla(selected.waitingSince, nowMs)
      : null),
    [selected, nowMs],
  );
  const pinnedNotes = useMemo(
    () => messages.filter((message) => message.direction === 'note'),
    [messages],
  );
  const groupedMessages = useMemo(
    () => groupMessages(messages),
    [messages],
  );

  const loadTgAccounts = useCallback(async () => {
    if (!canUseChannels) return;
    try {
      const res = await supportChatsApi.telegramAccounts();
      setTgAccounts(res.accounts);
    } catch {
      // ignore
    }
  }, [canUseChannels]);

  useEffect(() => {
    const t = window.setTimeout(() => setSearchQuery(searchInput.trim()), 280);
    return () => window.clearTimeout(t);
  }, [searchInput]);

  const loadList = useCallback(async (silent = false) => {
    if (mode === 'instagram') return;
    if (silent && inFlightListRef.current) return;
    inFlightListRef.current = true;
    try {
      const conversations = mode === 'team'
        ? (await supportChatsApi.listStaff()).conversations
        : await supportChatsApi.list(
          filter,
          mode === 'telegram' ? 'telegram' : 'website',
          mode === 'telegram' ? (tgAccountFilter || undefined) : undefined,
          searchQuery || undefined,
          { limit: 50, offset: 0 },
        ).then((data) => {
          setUnassignedCount(data.unassignedCount);
          if (typeof data.unansweredCount === 'number') setUnansweredCount(data.unansweredCount);
          setListHasMore(Boolean(data.hasMore));
          setListNextOffset(data.nextOffset ?? null);
          return data.conversations;
        });
      if (mode === 'team') {
        setListHasMore(false);
        setListNextOffset(null);
      }
      setConversations(conversations);
      setError(null);
      if (!silent) {
        setSelectedId((current) => (
          current && conversations.some((item) => item.id === current)
            ? current
            : conversations[0]?.id || null
        ));
      }
    } catch (cause) {
      if (!silent) setError(cause instanceof Error ? cause.message : 'Не удалось загрузить чаты');
    } finally {
      inFlightListRef.current = false;
      if (!silent) setLoading(false);
    }
  }, [filter, mode, searchQuery, tgAccountFilter]);

  const loadMoreConversations = useCallback(async () => {
    if (mode === 'instagram' || mode === 'team' || !listHasMore || listNextOffset == null || loadingMoreList) return;
    setLoadingMoreList(true);
    try {
      const data = await supportChatsApi.list(
        filter,
        mode === 'telegram' ? 'telegram' : 'website',
        mode === 'telegram' ? (tgAccountFilter || undefined) : undefined,
        searchQuery || undefined,
        { limit: 50, offset: listNextOffset },
      );
      setUnassignedCount(data.unassignedCount);
      if (typeof data.unansweredCount === 'number') setUnansweredCount(data.unansweredCount);
      setListHasMore(Boolean(data.hasMore));
      setListNextOffset(data.nextOffset ?? null);
      setConversations((current) => {
        const seen = new Set(current.map((item) => item.id));
        const extra = data.conversations.filter((item) => !seen.has(item.id));
        return extra.length > 0 ? [...current, ...extra] : current;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось подгрузить чаты');
    } finally {
      setLoadingMoreList(false);
    }
  }, [filter, listHasMore, listNextOffset, loadingMoreList, mode, searchQuery, tgAccountFilter]);

  const loadDetail = useCallback(async (id: string, silent = false) => {
    if (silent && inFlightDetailRef.current) return;
    const seq = ++detailReqSeqRef.current;
    inFlightDetailRef.current = true;
    if (!silent) setDetailLoading(true);
    try {
      const data = await supportChatsApi.detail(id, { limit: 100 });
      if (seq !== detailReqSeqRef.current) return;
      setMessages(data.messages);
      if (!silent) setDetailScrollTick((n) => n + 1);
      setHasMoreMessages(Boolean(data.hasMoreMessages));
      setOldestMessageId(data.oldestMessageId ?? null);
      if (Array.isArray(data.presence)) {
        setPresence(data.presence.filter((entry) => entry.userId !== me?.id));
      }
      setConversations((current) => {
        const exists = current.some((item) => item.id === data.conversation.id);
        if (!exists) return [data.conversation, ...current];
        return current.map((item) => (
          item.id === data.conversation.id ? { ...item, ...data.conversation } : item
        ));
      });
      setError(null);
    } catch (cause) {
      if (seq !== detailReqSeqRef.current) return;
      if (!silent) setError(cause instanceof Error ? cause.message : 'Не удалось открыть чат');
    } finally {
      inFlightDetailRef.current = false;
      if (seq === detailReqSeqRef.current) setDetailLoading(false);
    }
  }, [me?.id]);

  const loadOlderMessages = useCallback(async () => {
    if (!selectedId || !hasMoreMessages || !oldestMessageId || loadingOlderMessages) return;
    setLoadingOlderMessages(true);
    try {
      const data = await supportChatsApi.detail(selectedId, { beforeId: oldestMessageId, limit: 100 });
      setHasMoreMessages(Boolean(data.hasMoreMessages));
      setOldestMessageId(data.oldestMessageId ?? null);
      setMessages((current) => {
        const seen = new Set(current.map((m) => m.id));
        const older = data.messages.filter((m) => !seen.has(m.id));
        return older.length > 0 ? [...older, ...current] : current;
      });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось загрузить ранние сообщения');
    } finally {
      setLoadingOlderMessages(false);
    }
  }, [hasMoreMessages, loadingOlderMessages, oldestMessageId, selectedId]);

  const loadDiskStats = useCallback(async () => {
    try {
      const stats = await supportChatsApi.attachmentsStats();
      setDiskStats({
        filesCount: stats.filesCount,
        totalBytes: stats.totalBytes,
        retentionDays: stats.retentionDays,
      });
    } catch {
      // ignore if forbidden or unavailable
    }
  }, []);

  useEffect(() => {
    if (me?.role === 'admin') void loadDiskStats();
  }, [loadDiskStats, me?.role]);

  useEffect(() => {
    void supportChatsApi.me().then(setMe).catch(() => setMe(null));
    void supportChatsApi.operators().then((data) => {
      setOperators(data.operators);
      setTransferTo(data.operators[0]?.id ?? '');
    }).catch(() => setOperators([]));
    void supportChatsApi.scripts().then((data) => setScripts(data.scripts)).catch(() => setScripts([]));
  }, []);

  useEffect(() => {
    const m = searchParams.get('mode');
    if (m === 'site' || m === 'telegram' || m === 'team' || m === 'instagram') setMode(m);
  }, [searchParams]);

  useEffect(() => {
    if (me && me.role === 'viewer' && (mode === 'instagram' || mode === 'telegram')) {
      setMode('site');
    }
  }, [me, mode]);

  useEffect(() => {
    if (!canUseChannels) {
      setInstagramUnread(0);
      return;
    }
    let cancelled = false;
    const loadIgUnread = () => {
      if (document.visibilityState !== 'visible') return;
      instagramApi
        .unreadCount()
        .then((res) => {
          if (!cancelled) setInstagramUnread(res.unread ?? 0);
        })
        .catch(() => {
          // ignore
        });
    };
    loadIgUnread();
    const timer = window.setInterval(loadIgUnread, 10000);
    document.addEventListener('visibilitychange', loadIgUnread);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', loadIgUnread);
    };
  }, [canUseChannels]);

  useEffect(() => {
    const colleague = operators.find((operator) => operator.id !== me?.id);
    setWriteTo(colleague?.id ?? '');
  }, [me?.id, operators]);

  useEffect(() => {
    if (!requestedId) return;
    setSelectedId(requestedId);
    setMobileThread(true);
  }, [requestedId]);

  useEffect(() => {
    if (mode === 'instagram') return;
    setLoading(true);
    void loadList();
  }, [loadList, mode]);

  const loadExamples = useCallback(async (exFilter: 'pending' | 'approved' | 'all' = examplesFilter) => {
    if (!isAdmin) return;
    setExamplesLoading(true);
    try {
      const res = await instagramApi.listReplyExamples(exFilter === 'all' ? undefined : exFilter);
      setExamples(res.items);
      setPendingExamplesCount(res.pendingCount);
      setApprovedExamplesCount(res.approvedCount);
    } catch {
      // ignore
    } finally {
      setExamplesLoading(false);
    }
  }, [examplesFilter, isAdmin]);

  useEffect(() => {
    if (!isAdmin || !isCustomerMode) return;
    void loadExamples('pending');
  }, [isAdmin, isCustomerMode, loadExamples]);

  useEffect(() => {
    const timer = window.setInterval(() => setNowMs(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    if (mode === 'instagram') return;
    setAiDraftMeta(null);
    setLastAiDraftText(null);
    if (!selectedId) {
      lastSelectedIdRef.current = null;
      setMessages([]);
      setDetailLoading(false);
      return;
    }
    const switched = lastSelectedIdRef.current !== selectedId;
    lastSelectedIdRef.current = selectedId;
    if (switched) {
      aiDraftReqSeqRef.current += 1;
      setMessages([]);
      setDraft('');
      setPendingFile(null);
      setInserted(null);
      setCloseArmed(false);
      setNotesModalOpen(false);
      setAiDraftLoading(false);
      setCopiedDraft(false);
      setSavedExampleNotice(false);
    }
    void loadDetail(selectedId, !switched);
  }, [loadDetail, mode, selectedId]);

  useEffect(() => {
    if (detailScrollTick === 0) return;
    const scrollDown = () => {
      if (logRef.current) logRef.current.scrollTop = logRef.current.scrollHeight;
    };
    scrollDown();
    const rafId = requestAnimationFrame(scrollDown);
    const tId = window.setTimeout(scrollDown, 150);
    return () => {
      cancelAnimationFrame(rafId);
      window.clearTimeout(tId);
    };
  }, [detailScrollTick]);

  useEffect(() => {
    const node = logRef.current;
    if (!node || detailLoading) return;
    const distanceFromBottom = node.scrollHeight - node.scrollTop - node.clientHeight;
    if (distanceFromBottom < 140) {
      node.scrollTop = node.scrollHeight;
    }
  }, [detailLoading, messages.length]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 168)}px`;
  }, [draft, composerMode, selectedId]);

  useEffect(() => {
    if (canUseChannels && mode === 'telegram') {
      void loadTgAccounts();
    }
  }, [canUseChannels, loadTgAccounts, mode]);

  useEffect(() => {
    if (mode === 'instagram' || !me) return;
    let cancelled = false;
    let source: EventSource | null = null;
    let reconnectTimer: number | null = null;

    const refreshActive = () => {
      if (document.visibilityState !== 'visible') return;
      void loadList(true);
      if (selectedId) void loadDetail(selectedId, true);
      if (canUseChannels && mode === 'telegram') void loadTgAccounts();
    };

    const connect = async () => {
      try {
        const url = await supportChatsApi.getStreamUrl();
        if (cancelled) return;
        source = new EventSource(url);
        source.addEventListener('ready', () => {
          if (!cancelled) setLiveConnected(true);
        });
        source.addEventListener('chat', (ev) => {
          if (cancelled) return;
          try {
            const payload = JSON.parse((ev as MessageEvent<string>).data) as {
              type?: string;
              conversationId?: string;
              channel?: string;
              presence?: ChatPresenceEntry[];
            };
            if (payload.type === 'presence_updated') {
              if (payload.conversationId && payload.conversationId === selectedId && Array.isArray(payload.presence)) {
                setPresence(payload.presence.filter((entry) => entry.userId !== me?.id));
              }
              return;
            }
            const relevantChannel =
              (mode === 'telegram' && payload.channel === 'telegram')
              || (mode === 'site' && payload.channel === 'website')
              || (mode === 'team' && payload.channel === 'staff');
            if (relevantChannel) {
              void loadList(true);
              if (mode === 'telegram' && canUseChannels) void loadTgAccounts();
            }
            if (payload.conversationId && payload.conversationId === selectedId) {
              void loadDetail(selectedId, true);
            }
            if (
              payload.type === 'message_created'
              && (document.visibilityState !== 'visible' || payload.conversationId !== selectedId)
            ) {
              if (!soundMutedRef.current) {
                try {
                  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
                  if (AudioCtx) {
                    const ctx = new AudioCtx();
                    const osc = ctx.createOscillator();
                    const gain = ctx.createGain();
                    osc.type = 'sine';
                    osc.frequency.setValueAtTime(880, ctx.currentTime);
                    osc.frequency.exponentialRampToValueAtTime(660, ctx.currentTime + 0.12);
                    gain.gain.setValueAtTime(0.06, ctx.currentTime);
                    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.18);
                    osc.connect(gain);
                    gain.connect(ctx.destination);
                    osc.start();
                    osc.stop(ctx.currentTime + 0.19);
                  }
                } catch {}
              }
              if (
                document.visibilityState !== 'visible'
                && typeof Notification !== 'undefined'
                && Notification.permission === 'granted'
              ) {
                try {
                  const channelTitle = payload.channel === 'telegram' ? 'Telegram' : payload.channel === 'staff' ? 'Команда' : 'Чат сайта';
                  new Notification(`Новое сообщение · ${channelTitle}`, {
                    body: 'Откройте PrintCore CRM для ответа.',
                    tag: `chat-${payload.conversationId || 'msg'}`,
                  });
                } catch {}
              }
            }
          } catch {
            refreshActive();
          }
        });
        source.onerror = () => {
          if (cancelled) return;
          setLiveConnected(false);
          source?.close();
          source = null;
          if (reconnectTimer == null) {
            reconnectTimer = window.setTimeout(() => {
              reconnectTimer = null;
              if (!cancelled) void connect();
            }, 4000);
          }
        };
      } catch {
        if (!cancelled) setLiveConnected(false);
      }
    };

    void connect();
    const fallbackTimer = window.setInterval(() => {
      if (!source || source.readyState !== EventSource.OPEN) {
        refreshActive();
      }
    }, 30000);
    document.addEventListener('visibilitychange', refreshActive);

    return () => {
      cancelled = true;
      setLiveConnected(false);
      if (reconnectTimer != null) window.clearTimeout(reconnectTimer);
      window.clearInterval(fallbackTimer);
      document.removeEventListener('visibilitychange', refreshActive);
      source?.close();
    };
  }, [canUseChannels, loadDetail, loadList, loadTgAccounts, me, mode, selectedId]);

  useEffect(() => {
    setPresence([]);
    if (!me || mode === 'instagram' || !selectedId) return;
    const convId = selectedId;
    const ping = (active: boolean) => {
      void supportChatsApi.presence(convId, { active, typing: false }).then((res) => {
        if (active && Array.isArray(res.presence)) {
          setPresence(res.presence.filter((entry) => entry.userId !== me.id));
        }
      }).catch(() => {});
    };
    ping(true);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'visible') ping(true);
    }, 15_000);
    return () => {
      window.clearInterval(interval);
      ping(false);
    };
  }, [me, mode, selectedId]);

  useEffect(() => {
    const baseTitle = 'Чаты — PrintCore CRM';
    const unreadTotal = conversations.reduce((sum, item) => sum + (item.operatorUnread || 0), 0);
    document.title = unreadTotal > 0 ? `(${unreadTotal}) ${baseTitle}` : baseTitle;
    return () => {
      document.title = 'PrintCore CRM';
    };
  }, [conversations]);

  useEffect(() => {
    const onGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        if (notesModalOpen) {
          setNotesModalOpen(false);
          return;
        }
        if (scriptsOpen) {
          setScriptsOpen(false);
          return;
        }
        if (examplesOpen) {
          setExamplesOpen(false);
          return;
        }
        if (searchInput || searchQuery) {
          setSearchInput('');
          setSearchQuery('');
        }
        return;
      }
      if (event.altKey && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        if (conversations.length === 0) return;
        event.preventDefault();
        const idx = conversations.findIndex((item) => item.id === selectedId);
        const delta = event.key === 'ArrowDown' ? 1 : -1;
        const nextIdx = idx < 0
          ? 0
          : (idx + delta + conversations.length) % conversations.length;
        const target = conversations[nextIdx];
        if (target) {
          setSelectedId(target.id);
          setMobileThread(true);
        }
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [conversations, examplesOpen, notesModalOpen, scriptsOpen, searchInput, searchQuery, selectedId]);

  const handleManualRefresh = () => {
    if (mode === 'instagram' || refreshing) return;
    setRefreshing(true);
    const jobs: Array<Promise<unknown>> = [loadList(true)];
    if (selectedId) jobs.push(loadDetail(selectedId, true));
    if (canUseChannels && mode === 'telegram') jobs.push(loadTgAccounts());
    void Promise.allSettled(jobs).finally(() => setRefreshing(false));
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Не удалось выполнить действие');
    } finally {
      setBusy(false);
    }
  };

  const choose = (id: string) => {
    setSelectedId(id);
    setMobileThread(true);
    setScriptsOpen(false);
  };

  const onSend = (event?: FormEvent) => {
    event?.preventDefault();
    const text = draft.trim();
    const isNote = composerMode === 'note' && selected?.channel !== 'staff';
    const file = isNote ? null : pendingFile;
    if (!selectedId || (!text && !file) || busy || sendingRef.current) return;
    sendingRef.current = true;
    const prevAiDraft = !isNote && !file && isAdmin && selected?.channel !== 'staff' ? (lastAiDraftText || undefined) : undefined;
    void run(async () => {
      const result = isNote
        ? await supportChatsApi.addNote(selectedId, text)
        : file
          ? await supportChatsApi.replyWithAttachment(selectedId, file, text)
          : await supportChatsApi.reply(selectedId, text, prevAiDraft);
      setDraft('');
      if (!isNote) {
        setPendingFile(null);
        if (fileInputRef.current) fileInputRef.current.value = '';
      }
      setInserted(null);
      setAiDraftMeta(null);
      setLastAiDraftText(null);
      if (prevAiDraft && prevAiDraft.trim() !== text) {
        void loadExamples(examplesFilter);
      }
      setMessages((current) => [...current.filter((item) => item.id !== result.message.id), result.message]);
      setConversations((current) => current.map((item) => (
        item.id === result.conversation.id ? result.conversation : item
      )));
    }).finally(() => {
      sendingRef.current = false;
    });
  };

  const handleGenerateAiDraft = async () => {
    if (!canUseChannels || !selected || selected.channel === 'staff' || aiDraftLoading || messages.length === 0) return;
    const targetConvId = selected.id;
    const reqSeq = ++aiDraftReqSeqRef.current;
    setAiDraftLoading(true);
    setError(null);
    try {
      const res = await supportChatsApi.generateAiDraft(targetConvId);
      // Игнорируем устаревший ответ AI, если оператор уже переключился на другой диалог
      if (selectedIdRef.current !== targetConvId || aiDraftReqSeqRef.current !== reqSeq) return;
      setDraft(res.reply);
      setInserted(null);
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
    if (!isAdmin || !selected || selected.channel === 'staff' || !draft.trim()) return;
    const lastClientMsg = [...messages].reverse().find((m) => m.direction === 'in' && m.text?.trim());
    if (!lastClientMsg?.text?.trim()) return;
    setSavingExample(true);
    setError(null);
    try {
      await instagramApi.saveReplyExample({
        channel: selected.channel === 'telegram' ? 'telegram' : 'web',
        conversationId: null,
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
    if (!isAdmin || !selected || selected.channel === 'staff' || !draft.trim() || savingExample || checkingConflictId !== null) return;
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
    if (!isAdmin) return;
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
        setError(err instanceof Error ? err.message : 'Не удалось проверить эталон на конфликты');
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
    if (!isAdmin) return;
    try {
      await instagramApi.deleteReplyExample(id);
      await loadExamples(examplesFilter);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Не удалось удалить эталон');
    }
  };

  const saveScript = async (id: number, title: string, body: string) => {
    await run(async () => {
      const result = await supportChatsApi.updateScript(id, title, body);
      setScripts((current) => current.map((item) => (item.id === id ? { ...item, ...result.script } : item)));
    });
  };

  const hint = useMemo(() => {
    if (!selected) return '';
    if (selected.channel === 'staff') return `Сообщение увидит ${selected.customerName}`;
    if (selected.status === 'closed') return 'Чат закрыт';
    if (!selected.assignedUserId) return 'Отправка заберёт чат на вас';
    if (selected.mine) return 'Сообщение уйдёт клиенту от вашего имени';
    return `Чат ведёт ${selected.assignedUserName || 'другой сотрудник'} — ваш ответ уйдёт клиенту и переведёт чат на вас`;
  }, [selected]);

  const canSend = selected?.channel === 'staff'
    ? Boolean(draft.trim())
    : Boolean(selected && selected.status !== 'closed' && draft.trim());

  const colleagues = operators.filter((operator) => operator.id !== me?.id);

  const startStaffChat = () => {
    if (writeTo === '' || busy) return;
    void run(async () => {
      const result = await supportChatsApi.openStaff(Number(writeTo));
      setConversations((current) => [
        result.conversation,
        ...current.filter((item) => item.id !== result.conversation.id),
      ]);
      setSelectedId(result.conversation.id);
      setMobileThread(true);
    });
  };

  const modeSwitcher = (
    <div className="chats-modes" role="tablist" aria-label="Канал чатов">
      <button
        type="button"
        className={`chats-mode${mode === 'site' ? ' is-on' : ''}`}
        onClick={() => { setMode('site'); setScriptsOpen(false); setMobileThread(false); }}
      >
        Сайт
      </button>
      {canUseChannels ? (
        <button
          type="button"
          className={`chats-mode${mode === 'telegram' ? ' is-on' : ''}`}
          onClick={() => { setMode('telegram'); setScriptsOpen(false); setMobileThread(false); }}
        >
          Telegram
        </button>
      ) : null}
      <button
        type="button"
        className={`chats-mode${mode === 'team' ? ' is-on' : ''}`}
        onClick={() => { setMode('team'); setScriptsOpen(false); setMobileThread(false); }}
      >
        Команда
      </button>
      {canUseChannels ? (
        <button
          type="button"
          className={`chats-mode${mode === 'instagram' ? ' is-on' : ''}`}
          onClick={() => { setMode('instagram'); setScriptsOpen(false); setMobileThread(false); }}
        >
          Instagram{instagramUnread > 0 ? ` (${instagramUnread > 99 ? '99+' : instagramUnread})` : ''}
        </button>
      ) : null}
    </div>
  );

  return (
    <AdminPageLayout
      className="chats-page"
      title="Чаты"
      description={
        mode === 'instagram'
          ? 'Связь · Instagram Direct (только администраторы)'
          : mode === 'telegram'
            ? 'Связь · Telegram (только администраторы)'
            : mode === 'team'
              ? 'Связь · переписка команды'
              : 'Связь · чаты с сайта'
      }
      icon={<AppIcon name={mode === 'instagram' ? 'camera' : 'bell'} size="sm" />}
      backTo="/"
      headerExtra={(
        <>
          {isCustomerMode && <span className="chats-count">{unassignedCount} не взят</span>}
          {isCustomerMode && isAdmin ? (
            <button
              type="button"
              className="ig-btn"
              onClick={() => {
                setExamplesOpen(true);
                void loadExamples(examplesFilter);
              }}
              title="Правки операторов и одобренные эталоны для обучения AI-бота"
            >
              <AppIcon name="sparkles" size="xs" />
              Эталоны AI ({approvedExamplesCount})
              {pendingExamplesCount > 0 ? (
                <span className="ig-unread-badge">{pendingExamplesCount}</span>
              ) : null}
            </button>
          ) : null}
          {isCustomerMode && (
            <button type="button" className="chats-btn ghost" onClick={() => setScriptsOpen((value) => !value)}>
              {scriptsOpen ? 'К переписке' : 'Скрипты'}
            </button>
          )}
          {mode !== 'instagram' && (
            <>
              {isAdmin && diskStats && (
                <button
                  type="button"
                  className="ig-btn"
                  disabled={cleaningDisk}
                  onClick={() => {
                    if (!window.confirm(`Очистить вложения старше ${diskStats.retentionDays} дн.?`)) return;
                    setCleaningDisk(true);
                    void supportChatsApi.cleanupAttachments(diskStats.retentionDays)
                      .then((res) => {
                        setError(null);
                        window.alert(`Удалено файлов: ${res.deletedFiles} (освобождено ${formatFileSize(res.freedBytes) || '0 Б'})`);
                        void loadDiskStats();
                      })
                      .catch((cause) => {
                        setError(cause instanceof Error ? cause.message : 'Не удалось очистить хранилище');
                      })
                      .finally(() => setCleaningDisk(false));
                  }}
                  title={`Вложений на диске: ${diskStats.filesCount} · Автоочистка старше ${diskStats.retentionDays} дн.`}
                >
                  {cleaningDisk ? 'Очистка...' : `Диск: ${formatFileSize(diskStats.totalBytes) || '0 Б'}`}
                </button>
              )}
              <button
                type="button"
                className="ig-btn"
                onClick={() => {
                  const next = !soundMuted;
                  setSoundMuted(next);
                  if (!next && typeof Notification !== 'undefined' && Notification.permission === 'default') {
                    void Notification.requestPermission().catch(() => {});
                  }
                }}
                title={soundMuted ? 'Включить звук и уведомления о новых сообщениях' : 'Выключить звук уведомлений'}
                aria-label={soundMuted ? 'Включить уведомления' : 'Выключить уведомления'}
              >
                {soundMuted ? 'Звук выкл.' : 'Звук вкл.'}
              </button>
              <button
                type="button"
                className="ig-btn"
                onClick={handleManualRefresh}
                disabled={refreshing}
                title={liveConnected ? 'Режим реального времени подключён (SSE). Нажмите для ручного обновления' : 'Обновить список и текущую переписку'}
              >
                <span className={`chats-live-dot${liveConnected ? '' : ' is-off'}`} aria-hidden="true" />
                <AppIcon name="refresh" size="xs" />
                {refreshing ? 'Обновление...' : 'Обновить'}
              </button>
            </>
          )}
          {mode === 'instagram' && canUseChannels && igControls ? (
            <div className="ig-header-actions">
              {isAdmin ? (
                <>
                  <button
                    type="button"
                    className={`ig-status-pill ${igControls.configStatus?.readyToReceive ? 'is-ready' : 'is-warn'}`}
                    onClick={igControls.openSetup}
                    title="Статус подключения Meta Webhook и тестовое сообщение"
                  >
                    <span className="ig-status-dot" />
                    {igControls.configStatus?.readyToReceive
                      ? igControls.configStatus.readyToReply
                        ? 'Подключён (приём + ответы)'
                        : 'Подключён (только приём)'
                      : 'Настроить подключение'}
                  </button>
                  <button
                    type="button"
                    className="ig-btn"
                    onClick={igControls.openExamples}
                    title="Правки операторов и одобренные эталоны для обучения AI-бота"
                  >
                    <AppIcon name="sparkles" size="xs" />
                    Эталоны AI ({igControls.approvedExamplesCount})
                    {igControls.pendingExamplesCount > 0 ? (
                      <span className="ig-unread-badge">{igControls.pendingExamplesCount}</span>
                    ) : null}
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className="ig-btn"
                onClick={igControls.refresh}
                title="Обновить список"
              >
                <AppIcon name="refresh" size="xs" />
                Обновить
              </button>
            </div>
          ) : null}
        </>
      )}
    >
      {mode === 'instagram' && canUseChannels ? (
        <InstagramInboxPage
          embedded
          modeSwitcher={modeSwitcher}
          onUnreadChange={setInstagramUnread}
          onControlsReady={setIgControls}
        />
      ) : (
      <div className={`chats-shell${mobileThread ? ' is-thread' : ''}`}>
        <section className="chats-list">
          {modeSwitcher}
          {mode === 'team' ? (
            <div className="chats-compose">
              {colleagues.length === 0 ? (
                <p className="chats-empty">В команде пока больше никого нет.</p>
              ) : (
                <>
                  <select aria-label="Кому написать" value={writeTo} onChange={(event) => setWriteTo(Number(event.target.value))}>
                    {colleagues.map((operator) => (
                      <option key={operator.id} value={operator.id}>{operator.name}</option>
                    ))}
                  </select>
                  <button type="button" className="chats-btn go" disabled={busy || writeTo === ''} onClick={startStaffChat}>Написать</button>
                </>
              )}
            </div>
          ) : (
            <>
              <div className="chats-tabs" role="tablist" aria-label="Фильтр чатов">
                {FILTERS.map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    className={`chats-tab${filter === item.id ? ' is-on' : ''}`}
                    onClick={() => setFilter(item.id)}
                  >
                    <span>{item.label}</span>
                    {item.id === 'unassigned' && unassignedCount > 0 && (
                      <span className="chats-tab-count">{unassignedCount}</span>
                    )}
                    {item.id === 'unanswered' && unansweredCount > 0 && (
                      <span className="chats-tab-count">{unansweredCount}</span>
                    )}
                  </button>
                ))}
              </div>
              {mode === 'telegram' && tgAccounts.length > 0 && (
                <div className="chats-account-chips" role="tablist" aria-label="Фильтр по Telegram-аккаунтам">
                  <button
                    type="button"
                    className={`chats-account-chip${tgAccountFilter === '' ? ' is-on' : ''}`}
                    onClick={() => setTgAccountFilter('')}
                  >
                    Все
                  </button>
                  {tgAccounts.map((acc) => (
                    <button
                      key={acc.key}
                      type="button"
                      className={`chats-account-chip${tgAccountFilter === acc.key ? ' is-on' : ''}`}
                      onClick={() => setTgAccountFilter(acc.key)}
                    >
                      {acc.label}
                      {acc.count > 0 && <span className="chats-account-chip-count">{acc.count}</span>}
                    </button>
                  ))}
                </div>
              )}
              <div className="chats-search-wrap">
                <input
                  type="search"
                  className="chats-search-input"
                  value={searchInput}
                  onChange={(event) => setSearchInput(event.target.value)}
                  placeholder="Поиск по имени, телефону, заказу или тексту..."
                  aria-label="Поиск по чатам"
                />
                {searchInput && (
                  <button
                    type="button"
                    className="chats-search-clear"
                    onClick={() => { setSearchInput(''); setSearchQuery(''); }}
                    aria-label="Очистить поиск"
                  >
                    ×
                  </button>
                )}
              </div>
            </>
          )}
          <div className="chats-rows">
            {loading && Array.from({ length: 6 }).map((_, idx) => (
              <div key={`skel-${idx}`} className="chats-skel-row" aria-hidden="true">
                <div className="chats-skel chats-skel-ava" />
                <div className="chats-skel-body">
                  <div className="chats-skel chats-skel-line" />
                  <div className="chats-skel chats-skel-line short" />
                  <div className="chats-skel chats-skel-line wide" />
                </div>
              </div>
            ))}
            {!loading && conversations.length === 0 && (
              <div className="chats-empty-box">
                <strong>
                  {mode === 'telegram'
                    ? 'В Telegram пока тихо'
                    : mode === 'team'
                      ? 'Нет переписок с командой'
                      : 'Чатов пока нет'}
                </strong>
                <p>
                  {mode === 'telegram'
                    ? 'Новые сообщения с подключённых аккаунтов появятся здесь автоматически.'
                    : mode === 'team'
                      ? 'Выберите коллегу выше, чтобы начать диалог.'
                      : 'В выбранном фильтре пока нет обращений.'}
                </p>
              </div>
            )}
            {!loading && conversations.map((chat) => {
              const label = assignment(chat);
              const open = chat.id === selectedId;
              const sla = chat.channel !== 'staff' && chat.awaitingReply
                ? formatWaitingSla(chat.waitingSince, nowMs)
                : null;
              const slaClass = sla?.level === 'critical'
                ? ' is-sla-critical'
                : sla?.level === 'warning'
                  ? ' is-sla-warning'
                  : '';
              const statusClass = chat.status === 'closed'
                ? 'is-closed'
                : !chat.assignedUserId && chat.channel !== 'staff'
                  ? 'is-free'
                  : chat.awaitingReply
                    ? 'is-waiting'
                    : chat.mine
                      ? 'is-mine'
                      : 'is-held';
              return (
                <article
                  key={chat.id}
                  className={`chats-row ${statusClass}${slaClass}${open ? ' is-on' : ''}`}
                >
                  <button type="button" className="chats-who" onClick={() => choose(chat.id)}>
                    <ChatAvatar name={chat.customerName} avatarUrl={chat.customerAvatarUrl} />
                    <span className="chats-meta">
                      <span className="chats-line">
                        <span className="chats-name">{chat.customerName}</span>
                        <span className="chats-time">{formatListTime(chat.lastMessageAt)}</span>
                      </span>
                      <span className="chats-preview">{chat.lastMessagePreview || (chat.channel === 'staff' ? 'Диалог открыт' : 'Новое обращение')}</span>
                      <span className="chats-foot">
                        <span className="chats-foot-tags">
                          <span className={`chats-state ${label.tone}`}>
                            <span className="chats-state-dot" aria-hidden="true" />
                            {label.text}
                          </span>
                          {chat.channel === 'telegram' && chat.telegramAccountLabel && (
                            <span className="chats-row-tag">{chat.telegramAccountLabel}</span>
                          )}
                          {chat.channel !== 'staff' && chat.orderRef && (
                            <span className="chats-row-tag">{chat.orderRef}</span>
                          )}
                        </span>
                        <span className="chats-foot-right">
                          {sla && (
                            <span
                              className={`chats-sla-badge is-${sla.level}`}
                              title="Время ожидания ответа клиента"
                            >
                              {sla.label}
                            </span>
                          )}
                          {chat.operatorUnread > 0 && <span className="chats-badge">{chat.operatorUnread}</span>}
                        </span>
                      </span>
                    </span>
                  </button>
                </article>
              );
            })}
            {listHasMore && mode !== 'team' && (
              <div className="chats-load-more">
                <button
                  type="button"
                  className="chats-btn"
                  disabled={loadingMoreList}
                  onClick={() => void loadMoreConversations()}
                >
                  {loadingMoreList ? 'Загрузка...' : 'Показать ещё'}
                </button>
              </div>
            )}
          </div>
        </section>

        <section className="chats-stage">
          <button type="button" className="chats-btn chats-back" onClick={() => setMobileThread(false)}>К списку</button>
          {error && <p className="chats-error">{error}</p>}
          {scriptsOpen ? (
            <div className="chats-editor">
              <h2>Скрипты ответа</h2>
              <p className="chats-note">{'{имя}'}, {'{телефон}'}, {'{номер_заказа}'} и {'{тема}'} подставятся в текст, когда скрипт вставляют в ответ.</p>
              {scripts.map((script) => (
                <ScriptCard key={script.id} script={script} disabled={busy} onSave={saveScript} onHide={(id) => void run(async () => {
                  await supportChatsApi.hideScript(id);
                  setScripts((current) => current.filter((item) => item.id !== id));
                })}
                />
              ))}
              <form className="chats-script-form" onSubmit={(event) => {
                event.preventDefault();
                void run(async () => {
                  const result = await supportChatsApi.createScript(newTitle, newBody);
                  setScripts((current) => [...current, result.script]);
                  setNewTitle('');
                  setNewBody('');
                });
              }}
              >
                <input value={newTitle} onChange={(event) => setNewTitle(event.target.value)} placeholder="Название" aria-label="Название скрипта" />
                <textarea value={newBody} onChange={(event) => setNewBody(event.target.value)} placeholder="Текст. Можно использовать {имя}, {телефон}, {номер_заказа} и {тема}" aria-label="Текст скрипта" />
                <div className="chats-script-actions">
                  <button type="submit" className="chats-btn go" disabled={busy || !newTitle.trim()}>Добавить</button>
                </div>
              </form>
            </div>
          ) : !selected ? (
            <p className="chats-empty">Выберите чат слева.</p>
          ) : (
            <>
              <header className="chats-head">
                <div className="chats-head-main">
                  <div className="chats-head-title-row">
                    <h2>{selected.customerName}</h2>
                    {selectedSla && (
                      <span
                        className={`chats-sla-badge is-${selectedSla.level}`}
                        title="Время ожидания ответа клиента"
                      >
                        {selectedSla.label}
                      </span>
                    )}
                    {selected.channel !== 'staff' && pinnedNotes.length > 0 && (
                      <button
                        type="button"
                        className="chats-note-pill"
                        onClick={() => setNotesModalOpen(true)}
                        title="Открыть все заметки по клиенту"
                      >
                        <AppIcon name="warning" size="xs" />
                        <span className="chats-note-pill-text">
                          {pinnedNotes[pinnedNotes.length - 1].text.replace(/\s+/g, ' ').trim()}
                        </span>
                        {pinnedNotes.length > 1 && (
                          <span className="chats-note-pill-count">{pinnedNotes.length}</span>
                        )}
                      </button>
                    )}
                    {presence.length > 0 && (() => {
                      const typingNow = presence.filter((entry) => entry.typing);
                      const label = typingNow.length > 0
                        ? `${typingNow.map((entry) => entry.name).join(', ')} печатает...`
                        : `${presence.map((entry) => entry.name).join(', ')} смотрит`;
                      return (
                        <span
                          className={`chats-presence-pill ${typingNow.length > 0 ? 'is-typing' : ''}`}
                          title={label}
                        >
                          <span className="chats-presence-dot" />
                          <span>{label}</span>
                        </span>
                      );
                    })()}
                  </div>
                  <div className="chats-chips">
                    <span className="chats-chip"><span className="chats-dot" />{channelMark(selected)}</span>
                    {selected.channel !== 'staff' && selected.customerPhone && (
                      <span className="chats-chip">{selected.customerPhone}</span>
                    )}
                    {selected.channel !== 'staff' && selected.customerEmail && (
                      <span className="chats-chip">{selected.customerEmail}</span>
                    )}
                    {selected.channel !== 'staff' && selected.orderRef && <span className="chats-chip">Заказ {selected.orderRef}</span>}
                    {selected.crmOrderId && (
                      <Link className="chats-chip chats-chip-link" to={`/?orderId=${selected.crmOrderId}`}>
                        В CRM {selected.crmOrderNumber || selected.crmOrderId}
                      </Link>
                    )}
                    {selected.channel !== 'staff' && <span className="chats-chip">{selected.topicLabel}</span>}
                  </div>
                </div>
                <div className="chats-head-right">
                  <div className="chats-owner">
                    {selected.channel === 'staff' ? 'Пишете' : 'Ведёт'}
                    <strong>
                      {selected.channel === 'staff'
                        ? shortPersonName(selected.customerName)
                        : selected.assignedUserId
                          ? (selected.mine ? 'Вы' : shortPersonName(selected.assignedUserName))
                          : 'Свободен'}
                    </strong>
                  </div>
                  {selected.channel !== 'staff' && selected.status !== 'closed' && (
                    <div className="chats-head-acts">
                      {!selected.assignedUserId && (
                        <button
                          type="button"
                          className="chats-btn go"
                          disabled={busy}
                          onClick={() => void run(async () => {
                            const result = await supportChatsApi.claim(selected.id);
                            setConversations((current) => current.map((item) => item.id === selected.id ? result.conversation : item));
                          })}
                        >
                          Взять
                        </button>
                      )}
                      {selected.assignedUserId && !selected.mine && (
                        <button
                          type="button"
                          className="chats-btn go"
                          disabled={busy}
                          onClick={() => {
                            const who = selected.assignedUserName || 'другой оператор';
                            if (!window.confirm(`Чат сейчас ведёт ${who}. Перехватить диалог?`)) return;
                            void run(async () => {
                              const result = await supportChatsApi.claim(selected.id, true);
                              setConversations((current) => current.map((item) => item.id === selected.id ? result.conversation : item));
                            });
                          }}
                        >
                          Перехватить
                        </button>
                      )}
                      {(selected.mine || me?.role === 'admin' || !selected.assignedUserId) && (
                        <div className="chats-transfer-group">
                          <select
                            className="chats-btn chats-transfer-select"
                            aria-label="Кому передать"
                            value={transferTo}
                            onChange={(event) => setTransferTo(Number(event.target.value))}
                          >
                            {operators.map((operator) => (
                              <option key={operator.id} value={operator.id}>{shortPersonName(operator.name)}</option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="chats-btn"
                            disabled={busy || transferTo === ''}
                            onClick={() => void run(async () => {
                              const result = await supportChatsApi.transfer(selected.id, Number(transferTo));
                              setConversations((current) => current.map((item) => item.id === selected.id ? result.conversation : item));
                            })}
                          >
                            Передать
                          </button>
                        </div>
                      )}
                      {(selected.mine || me?.role === 'admin') && selected.assignedUserId && (
                        <button
                          type="button"
                          className="chats-btn warn"
                          disabled={busy}
                          onClick={() => void run(async () => {
                            const result = await supportChatsApi.release(selected.id);
                            setConversations((current) => current.map((item) => item.id === selected.id ? result.conversation : item));
                          })}
                        >
                          Снять
                        </button>
                      )}
                      {(selected.mine || me?.role === 'admin' || !selected.assignedUserId) && (
                        <button
                          type="button"
                          className="chats-btn stop"
                          disabled={busy}
                          onClick={() => {
                            if (!closeArmed) {
                              setCloseArmed(true);
                              return;
                            }
                            void run(async () => {
                              const result = await supportChatsApi.close(selected.id);
                              setCloseArmed(false);
                              setConversations((current) => current.map((item) => item.id === selected.id ? result.conversation : item));
                            });
                          }}
                        >
                          {closeArmed ? 'Точно?' : 'Закрыть'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
              </header>
              <div className="chats-log" ref={logRef}>
                {detailLoading && messages.length === 0 ? (
                  <>
                    <div className="chats-skel-msg" aria-hidden="true">
                      <div className="chats-skel chats-skel-bubble" />
                    </div>
                    <div className="chats-skel-msg out" aria-hidden="true">
                      <div className="chats-skel chats-skel-bubble short" />
                    </div>
                    <div className="chats-skel-msg" aria-hidden="true">
                      <div className="chats-skel chats-skel-bubble tall" />
                    </div>
                  </>
                ) : (
                  <>
                    {hasMoreMessages && (
                      <div className="chats-load-more">
                        <button
                          type="button"
                          className="chats-btn"
                          disabled={loadingOlderMessages}
                          onClick={() => void loadOlderMessages()}
                        >
                          {loadingOlderMessages ? 'Загрузка...' : 'Загрузить более ранние сообщения'}
                        </button>
                      </div>
                    )}
                    {groupedMessages.map((group) => {
                      const imageAtts = group.messages
                        .map((m) => m.attachment)
                        .filter((att): att is ChatAttachment => Boolean(att && att.mimeType.startsWith('image/')));
                      const fileAtts = group.messages
                        .map((m) => m.attachment)
                        .filter((att): att is ChatAttachment => Boolean(att && !att.mimeType.startsWith('image/')));
                      const textLines = group.messages
                        .filter((m) => m.text && !isAutoAttachmentLabel(m))
                        .map((m) => ({ id: m.id, text: m.text }));
                      return (
                        <article
                          key={group.key}
                          className={`chats-msg ${group.direction === 'note' ? 'note' : group.direction === 'out' ? 'out' : 'in'}`}
                        >
                          <p className="chats-who-line">{
                            group.direction === 'note'
                              ? (
                                <>
                                  <AppIcon name="warning" size="xs" />
                                  Внутренняя заметка · {group.operatorName || 'Команда'}
                                </>
                              )
                              : selected.channel === 'staff'
                                ? (group.direction === 'out' ? (me?.name || 'Вы') : (group.operatorName || selected.customerName))
                                : (group.direction === 'out' ? (group.operatorName || 'Сотрудник') : 'Клиент')
                          }</p>
                          <div className="chats-bubble">
                            {imageAtts.length > 0 && (
                              <div className={`chats-att-grid${imageAtts.length === 1 ? ' is-single' : ''}`}>
                                {imageAtts.map((att) => (
                                  <ChatAttachmentView key={att.fileName} attachment={att} />
                                ))}
                              </div>
                            )}
                            {fileAtts.length > 0 && (
                              <div className="chats-att-list">
                                {fileAtts.map((att) => (
                                  <ChatAttachmentView key={att.fileName} attachment={att} />
                                ))}
                              </div>
                            )}
                            {textLines.length > 0 && (
                              <div className="chats-bubble-texts">
                                {textLines.map((line) => (
                                  <p key={line.id}>{line.text}</p>
                                ))}
                              </div>
                            )}
                          </div>
                          <p className="chats-stamp">
                            <span>{formatStamp(group.endedAt)}</span>
                            {(group.direction === 'out' || group.direction === 'note') && (
                              <button
                                type="button"
                                className="chats-msg-del"
                                disabled={busy}
                                title={
                                  selected.channel === 'telegram'
                                    ? 'Удалить из CRM (в Telegram сообщение удаляется отдельно)'
                                    : 'Удалить сообщение из чата'
                                }
                                onClick={() => {
                                  if (!selected) return;
                                  const count = group.messages.length;
                                  const prompt = selected.channel === 'telegram'
                                    ? `Удалить ${count > 1 ? `${count} сообщ.` : 'сообщение'} из CRM? (Из Telegram оно не удалится.)`
                                    : `Удалить ${count > 1 ? `${count} сообщ.` : 'сообщение'} из чата? Файл также будет удалён с диска.`;
                                  if (!window.confirm(prompt)) return;
                                  void run(async () => {
                                    const ids = group.messages.map((m) => m.id);
                                    for (const msgId of ids) {
                                      const res = await supportChatsApi.deleteMessage(selected.id, msgId);
                                      setConversations((current) => current.map((item) => item.id === selected.id ? res.conversation : item));
                                    }
                                    setMessages((current) => current.filter((m) => !ids.includes(m.id)));
                                  });
                                }}
                              >
                                Удалить
                              </button>
                            )}
                          </p>
                        </article>
                      );
                    })}
                    {messages.length === 0 && (
                      <div className="chats-empty-box">
                        <strong>Сообщений пока нет</strong>
                        <p>Напишите ответ ниже — он сразу отобразится в диалоге.</p>
                      </div>
                    )}
                  </>
                )}
              </div>
              {selected.status === 'closed' ? (
                <div className="chats-closed">Чат закрыт. Если клиент напишет снова, он вернётся в открытые.</div>
              ) : (
                <form className="chats-dock" onSubmit={onSend}>
                  {selected.channel !== 'staff' && composerMode === 'reply' && <div className="chats-scripts">
                    {scripts.map((script) => (
                      <button
                        key={script.id}
                        type="button"
                        className={`chats-script${inserted === script.title ? ' is-on' : ''}`}
                        onClick={() => {
                          const text = applyScript(script.body, selected);
                          setDraft(text);
                          setInserted(script.body.trim() ? script.title : null);
                        }}
                      >
                        <b>{script.title}</b>
                        <span>{scriptPreview(script.body)}</span>
                      </button>
                    ))}
                  </div>}
                  <div className={`chats-sheet${selected.channel !== 'staff' && composerMode === 'note' ? ' is-note' : ''}`}>
                    {selected.channel !== 'staff' && (
                      <div className="chats-composer-top">
                        <div className="chats-composer-modes" role="tablist" aria-label="Режим ввода">
                          <button
                            type="button"
                            className={`chats-composer-mode${composerMode === 'reply' ? ' is-on' : ''}`}
                            onClick={() => setComposerMode('reply')}
                          >
                            Ответ клиенту
                          </button>
                          <button
                            type="button"
                            className={`chats-composer-mode is-note${composerMode === 'note' ? ' is-on' : ''}`}
                            onClick={() => setComposerMode('note')}
                          >
                            <AppIcon name="warning" size="xs" />
                            Заметка для команды
                          </button>
                        </div>
                        {canUseChannels && composerMode === 'reply' && (
                          <div className="chats-composer-tools">
                            <button
                              type="button"
                              className="ig-btn ig-btn--ai"
                              onClick={() => void handleGenerateAiDraft()}
                              disabled={aiDraftLoading || messages.length === 0}
                              title="Сгенерировать готовый короткий ответ клиенту с актуальным расчётом из CRM"
                            >
                              <AppIcon name="sparkles" size="xs" />
                              {aiDraftLoading ? 'AI готовит...' : 'Черновик AI'}
                            </button>
                            {draft.trim() ? (
                              <>
                                {isAdmin ? (
                                  <button
                                    type="button"
                                    className="ig-btn"
                                    onClick={() => void handleSaveAsExample()}
                                    disabled={savingExample || checkingConflictId !== null}
                                    title="Проверить на противоречия и сохранить ответ как одобренный эталон для AI"
                                  >
                                    <AppIcon name="check" size="xs" />
                                    {checkingConflictId === 'composer'
                                      ? 'Проверка...'
                                      : savedExampleNotice
                                        ? 'Сохранено'
                                        : savingExample
                                          ? 'Сохранение...'
                                          : 'В эталоны'}
                                  </button>
                                ) : null}
                                <button
                                  type="button"
                                  className="ig-btn"
                                  onClick={() => void handleCopyDraft()}
                                  title="Скопировать текст ответа в буфер обмена"
                                >
                                  <AppIcon name="copy" size="xs" />
                                  {copiedDraft ? 'Скопировано' : 'Копировать'}
                                </button>
                              </>
                            ) : null}
                          </div>
                        )}
                      </div>
                    )}
                    {canUseChannels && selected.channel !== 'staff' && composerMode === 'reply' && aiDraftMeta ? (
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
                    {inserted && composerMode === 'reply' && <div className="chats-inserted">Вставлено из скрипта «{inserted}»</div>}
                    {pendingFile && composerMode === 'reply' && (
                      <div className="chats-pending-file">
                        <AppIcon name="link" size="xs" />
                        <span>{pendingFile.name} ({formatFileSize(pendingFile.size)})</span>
                        <button
                          type="button"
                          aria-label="Убрать файл"
                          onClick={() => {
                            setPendingFile(null);
                            if (fileInputRef.current) fileInputRef.current.value = '';
                          }}
                        >
                          <AppIcon name="x" size="xs" />
                        </button>
                      </div>
                    )}
                    {canUseChannels && selected.channel !== 'staff' && composerMode === 'reply' && aiDraftMeta?.warnings && aiDraftMeta.warnings.length > 0 ? (
                      <div
                        className={`chats-ai-warnings${aiDraftMeta.warnings.some((w) => w.severity === 'high') ? ' is-high' : ' is-medium'}`}
                        role="alert"
                      >
                        <div className="chats-ai-warnings__title">
                          <AppIcon name="warning" size="xs" />
                          <span>Проверьте черновик AI перед отправкой ({aiDraftMeta.warnings.length})</span>
                        </div>
                        <ul className="chats-ai-warnings__list">
                          {aiDraftMeta.warnings.map((w, i) => (
                            <li key={`${w.code}-${i}`} className={`chats-ai-warnings__item is-${w.severity}`}>
                              {w.message}
                            </li>
                          ))}
                        </ul>
                      </div>
                    ) : null}
                    <textarea
                      ref={textareaRef}
                      rows={1}
                      value={draft}
                      onChange={(event) => {
                        const next = event.target.value;
                        setDraft(next);
                        if (composerMode !== 'note' && selectedId && next.trim()) {
                          const now = Date.now();
                          if (now - lastTypingPingRef.current > 3500) {
                            lastTypingPingRef.current = now;
                            void supportChatsApi.presence(selectedId, { active: true, typing: true }).catch(() => {});
                          }
                        }
                      }}
                      onPaste={(event) => {
                        if (composerMode === 'note') return;
                        const item = Array.from(event.clipboardData?.items || []).find((i) => i.kind === 'file');
                        const file = item?.getAsFile();
                        if (file) {
                          if (file.size > 250 * 1024 * 1024) {
                            setError('Файл слишком большой (максимум 250 МБ)');
                            return;
                          }
                          setPendingFile(file);
                          event.preventDefault();
                        }
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' && (!event.shiftKey || event.ctrlKey || event.metaKey)) {
                          event.preventDefault();
                          onSend();
                        }
                      }}
                      placeholder={
                        selected.channel === 'staff'
                          ? 'Напишите коллеге...'
                          : composerMode === 'note'
                            ? 'Внутренняя заметка — клиент её НЕ увидит'
                            : 'Напишите ответ или вставьте скриншот (Ctrl+V)...'
                      }
                      aria-label={
                        selected.channel === 'staff'
                          ? 'Сообщение коллеге'
                          : composerMode === 'note'
                            ? 'Внутренняя заметка'
                            : 'Ответ клиенту'
                      }
                    />
                    <div className="chats-bar">
                      <div className="chats-as">
                        <span className="chats-mini">{initials(me?.name || 'Я')}</span>
                        <span>
                          {selected.channel !== 'staff' && composerMode === 'note'
                            ? 'Видит только команда'
                            : hint}
                        </span>
                      </div>
                      <div className="chats-as">
                        {composerMode === 'reply' && (
                          <>
                            <input
                              ref={fileInputRef}
                              type="file"
                              style={{ display: 'none' }}
                              onChange={(event) => {
                                const file = event.target.files?.[0] || null;
                                if (file && file.size > 250 * 1024 * 1024) {
                                  setError('Файл слишком большой (максимум 250 МБ)');
                                  event.target.value = '';
                                  return;
                                }
                                setPendingFile(file);
                              }}
                            />
                            <button
                              type="button"
                              className="chats-attach-btn"
                              onClick={() => fileInputRef.current?.click()}
                              disabled={busy || aiDraftLoading}
                              title="Прикрепить фото или файл (до 250 МБ)"
                              aria-label="Прикрепить файл"
                            >
                              <AppIcon name="link" size="xs" />
                            </button>
                          </>
                        )}
                        <span className="chats-key">Enter</span>
                        <button
                          type="submit"
                          className={`chats-send${selected.channel !== 'staff' && composerMode === 'note' ? ' is-note' : ''}`}
                          disabled={(composerMode === 'note' ? !draft.trim() : (!canSend && !pendingFile)) || busy || aiDraftLoading}
                        >
                          {selected.channel !== 'staff' && composerMode === 'note' ? 'Сохранить заметку' : 'Отправить'}
                        </button>
                      </div>
                    </div>
                  </div>
                </form>
              )}
            </>
          )}
        </section>
      </div>
      )}

      {selected && selected.channel !== 'staff' && notesModalOpen ? (
        <div className="ig-modal-backdrop" onClick={() => setNotesModalOpen(false)}>
          <div className="ig-modal chats-notes-modal" onClick={(e) => e.stopPropagation()}>
            <div className="ig-modal__header">
              <div className="chats-notes-modal-title">
                <AppIcon name="warning" size="sm" />
                <span>Заметки по клиенту · {selected.customerName}</span>
              </div>
              <button
                type="button"
                className="chats-btn ghost"
                onClick={() => setNotesModalOpen(false)}
                aria-label="Закрыть"
              >
                <AppIcon name="x" size="xs" />
              </button>
            </div>
            <div className="chats-notes-modal-body">
              {pinnedNotes.length === 0 ? (
                <p className="chats-empty">Заметок по этому клиенту пока нет.</p>
              ) : (
                [...pinnedNotes].reverse().map((note) => (
                  <div key={`modal-note-${note.id}`} className="chats-notes-modal-item">
                    <div className="chats-notes-modal-text">{note.text}</div>
                    <div className="chats-notes-modal-meta">
                      {note.operatorName || 'Команда'} · {formatStamp(note.createdAt)}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      ) : null}

      {isAdmin && isCustomerMode && examplesOpen ? (
        <div className="ig-modal-backdrop" onClick={() => setExamplesOpen(false)}>
          <div className="ig-modal ig-modal--wide" onClick={(e) => e.stopPropagation()}>
            <div className="ig-modal__header">
              <h3>Эталоны и правки AI-бота</h3>
              <button type="button" className="ig-btn" onClick={() => setExamplesOpen(false)}>
                Закрыть
              </button>
            </div>
            <div style={{ fontSize: 12, color: '#64748b' }}>
              Когда администратор правит черновик AI перед отправкой, правка попадает в «На проверке». После нажатия «Одобрить» бот сразу начинает учитывать её в будущих ответах (конкретные цены автоматически заменяются на <code>[цена из CRM]</code>).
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

      {isAdmin && isCustomerMode && conflictDialog ? (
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
    </AdminPageLayout>
  );
};

const ScriptCard: React.FC<{
  script: ReplyScript;
  disabled: boolean;
  onSave: (id: number, title: string, body: string) => Promise<void>;
  onHide: (id: number) => void;
}> = ({ script, disabled, onSave, onHide }) => {
  const [title, setTitle] = useState(script.title);
  const [body, setBody] = useState(script.body);
  return (
    <form className="chats-script-card" onSubmit={(event) => {
      event.preventDefault();
      void onSave(script.id, title, body);
    }}
    >
      <input value={title} onChange={(event) => setTitle(event.target.value)} aria-label="Название скрипта" />
      <textarea value={body} onChange={(event) => setBody(event.target.value)} aria-label="Текст скрипта" />
      <div className="chats-script-actions">
        <button type="submit" className="chats-btn go" disabled={disabled || !title.trim()}>Сохранить</button>
        <button type="button" className="chats-btn stop" disabled={disabled} onClick={() => onHide(script.id)}>Скрыть</button>
      </div>
    </form>
  );
};
