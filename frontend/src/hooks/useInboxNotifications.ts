import { useCallback, useEffect, useRef, useState } from 'react';
import {
  getInboxNotifications,
  markInboxNotificationsRead,
  type InboxNotification,
} from '../api';
import { useToastNotifications } from '../components/Toast';

const POLL_MS = 20000;

export function getInboxNotificationPath(notification: InboxNotification): string | null {
  const path = notification.payload?.path;
  return typeof path === 'string' && path.startsWith('/') && !path.startsWith('//') ? path : null;
}

export function useInboxNotifications(opts?: {
  enabled?: boolean;
  onExecutorAssigned?: (notification: InboxNotification) => void;
  onOpenPath?: (path: string, notification: InboxNotification) => void;
}) {
  const enabled = opts?.enabled !== false;
  const toast = useToastNotifications();
  const toastInfoRef = useRef(toast.info);
  toastInfoRef.current = toast.info;
  const toastWarningRef = useRef(toast.warning);
  toastWarningRef.current = toast.warning;
  const [items, setItems] = useState<InboxNotification[]>([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [open, setOpen] = useState(false);
  const knownIdsRef = useRef<Set<number>>(new Set());
  const bootstrappedRef = useRef(false);
  const refreshInFlightRef = useRef(false);
  const onExecutorAssignedRef = useRef(opts?.onExecutorAssigned);
  onExecutorAssignedRef.current = opts?.onExecutorAssigned;
  const onOpenPathRef = useRef(opts?.onOpenPath);
  onOpenPathRef.current = opts?.onOpenPath;
  const openNotificationRef = useRef<(notification: InboxNotification) => Promise<void>>(async () => {});

  const refresh = useCallback(async () => {
    if (!enabled) return;
    if (refreshInFlightRef.current) return;
    refreshInFlightRef.current = true;
    try {
      const res = await getInboxNotifications({ limit: 30 });
      const nextItems = Array.isArray(res.data?.items) ? res.data.items : [];
      const nextUnread = Number(res.data?.unreadCount) || 0;

      if (!bootstrappedRef.current) {
        knownIdsRef.current = new Set(nextItems.map((n) => n.id));
        bootstrappedRef.current = true;

        const unreadTasks = nextItems.filter((n) => !n.isRead && n.type === 'task_assigned');
        if (unreadTasks.length === 1) {
          const taskNotif = unreadTasks[0];
          const show = taskNotif.payload?.priority === 'urgent'
            ? toastWarningRef.current
            : toastInfoRef.current;
          show(taskNotif.title, taskNotif.message, {
            duration: 10000,
            action: {
              label: 'Открыть задачу',
              onClick: () => void openNotificationRef.current(taskNotif),
            },
          });
        } else if (unreadTasks.length > 1) {
          const first = unreadTasks[0];
          toastInfoRef.current(
            `У вас ${unreadTasks.length} новых задач`,
            'Откройте раздел задач, чтобы посмотреть назначенные поручения.',
            {
              duration: 10000,
              action: {
                label: 'Открыть задачи',
                onClick: () => onOpenPathRef.current?.('/tasks', first),
              },
            },
          );
        }
      } else {
        for (const n of nextItems) {
          if (knownIdsRef.current.has(n.id)) continue;
          knownIdsRef.current.add(n.id);
          if (!n.isRead) {
            if (n.type === 'task_assigned') {
              const show = n.payload?.priority === 'urgent'
                ? toastWarningRef.current
                : toastInfoRef.current;
              show(n.title, n.message, {
                duration: 10000,
                action: {
                  label: 'Открыть задачу',
                  onClick: () => void openNotificationRef.current(n),
                },
              });
            } else {
              const path = getInboxNotificationPath(n);
              toastInfoRef.current(
                n.title,
                n.message,
                path
                  ? {
                      action: {
                        label: 'Открыть',
                        onClick: () => void openNotificationRef.current(n),
                      },
                    }
                  : undefined,
              );
              if (n.type === 'executor_assigned') {
                onExecutorAssignedRef.current?.(n);
              }
            }
          }
        }
      }

      setItems(nextItems);
      setUnreadCount(nextUnread);
    } catch {
      // тихо: нет смысла спамить ошибками поллинга
    } finally {
      refreshInFlightRef.current = false;
    }
  }, [enabled]);

  useEffect(() => {
    if (!enabled) return;
    void refresh();
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    const onFocus = () => void refresh();
    const onVisibility = () => {
      if (document.visibilityState === 'visible') {
        void refresh();
      }
    };
    window.addEventListener('focus', onFocus);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [enabled, refresh]);

  const markAllRead = useCallback(async () => {
    try {
      const res = await markInboxNotificationsRead();
      setUnreadCount(Number(res.data?.unreadCount) || 0);
      setItems((prev) => prev.map((n) => ({ ...n, isRead: true })));
    } catch {
      // ignore
    }
  }, []);

  const markOneRead = useCallback(async (id: number) => {
    try {
      const res = await markInboxNotificationsRead([id]);
      setUnreadCount(Number(res.data?.unreadCount) || 0);
      setItems((prev) => prev.map((n) => (n.id === id ? { ...n, isRead: true } : n)));
    } catch {
      // ignore
    }
  }, []);

  const openNotification = useCallback(async (notification: InboxNotification) => {
    await markOneRead(notification.id);
    setOpen(false);
    const path = getInboxNotificationPath(notification);
    if (path) {
      onOpenPathRef.current?.(path, notification);
      return;
    }
    if (notification.type === 'executor_assigned') {
      onExecutorAssignedRef.current?.(notification);
    }
  }, [markOneRead]);
  openNotificationRef.current = openNotification;

  const unreadTasksCount = items.filter((n) => !n.isRead && n.type === 'task_assigned').length;

  return {
    items,
    unreadCount,
    unreadTasksCount,
    open,
    setOpen,
    refresh,
    markAllRead,
    markOneRead,
    openNotification,
  };
}
