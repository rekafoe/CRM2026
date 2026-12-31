import React, { useState, useEffect, useCallback, useMemo, useReducer, useRef } from 'react';
import { useNavigate } from 'react-router-dom';
import { Order, OrderActivityEvent } from '../types';
import {
  api,
  getOrders,
  getOrderById,
  getOrderPoolSync,
  reassignOrderByNumber,
  unassignOrderByNumber,
  cancelOnlineOrder,
  deleteOrder,
  getUsers,
  getDepartments,
  createPrepaymentLink,
  issueOrder,
  getOperatorsToday,
  updateOrderItem,
  updateOrderStatus,
  addOrderItem,
  getOrderActivity,
  updateOrderNotes,
  getAssignableUsers,
  type Department,
  type AssignableUser,
} from '../api';
import {
  completedOrderStatusId,
  isCompletedOrderStatusId,
  isPoolOrderStatusId,
  useOrderStatuses,
  type OrderStatus,
} from '../hooks/useOrderStatuses';
import { collectedPrepaymentAmount, parseNumberFlexible } from '../utils/numberInput';
import { isAwaitingOnlinePayment } from '../utils/poolPaymentStatus';
import { getOrderAmounts } from '../utils/orderTotal';
import { websiteWaitingLineAccess } from '../utils/websiteWaitingLineAccess';
import { FeatureFlaggedCalculator } from '../components/calculator/FeatureFlaggedCalculator';
import { AppIcon, MoneyAmount } from '../components/ui';
import { OrderContent } from '../components/optimized/OrderContent';
import { StatusTrack } from '../components/order/StatusTrack';
import {
  orderStatusCodeName,
  resolveOrderStatusCode,
  type OrderStatusCode,
} from '../components/order/orderStatusCode';
import { OrderTotal } from '../components/order/OrderTotal';
import { OrderBonusControl } from '../components/order/OrderBonusControl';
import { OrderPromoCodeControl } from '../components/order/OrderPromoCodeControl';
import { FilesModal } from '../components/FilesModal';
import { PrepaymentModal } from '../components/PrepaymentModal';
import { PrepaymentDetailsModal } from '../components/PrepaymentDetailsModal';
import { SendPaymentLinkModal } from '../components/SendPaymentLinkModal';
import { useToastNotifications } from '../components/Toast';
import { useLogger } from '../utils/logger';
import { useReasonPrompt } from '../components/common/useReasonPrompt';
import { useReasonPresets } from '../components/common/useReasonPresets';
import {
  OrderPoolFilters,
  OrderPoolList,
  PoolLoader,
  OrderPoolDetailHeader,
  getEffectiveResponsibleUserId,
  getPoolFulfillmentChip,
  shortPickupPointName,
  describeOrderPoolFilter,
  initialOrderPoolFilters,
  orderPoolFiltersReducer,
  ORDER_POOL_SEARCH_LIMIT,
} from '../components/orderPool';
import '../styles/order-pool.css';

const ORDER_POOL_LAST_SEEN_KEY = 'orderPoolLastSeenAt';
const FULL_ORDER_CACHE_TTL_MS = 30_000;
const FULL_ORDER_CACHE_MAX = 60;

function itemIdsSignature(items: Order['items']): string {
  if (!Array.isArray(items) || items.length === 0) return '';
  return items.map((item) => item.id).join(',');
}

/** При обновлении light-списка не затираем уже загруженные полные позиции, customer и notes выбранного заказа. */
function mergeSelectedWithLightList(previous: Order | null, list: Order[]): Order | null {
  if (!previous) return previous;
  const incoming = list.find((order) => order.id === previous.id);
  if (!incoming) return previous;

  const sameItems =
    Array.isArray(previous.items) &&
    previous.items.length > 0 &&
    itemIdsSignature(previous.items) === itemIdsSignature(incoming.items);
  const keepNotes = incoming.notes == null && previous.notes != null;
  const keepCustomer =
    previous.customer != null &&
    (incoming.customer == null ||
      (previous.customer.type != null && incoming.customer.type == null) ||
      (previous.customer.tax_id != null && incoming.customer.tax_id == null));

  return {
    ...incoming,
    ...(keepNotes ? { notes: previous.notes } : {}),
    ...(sameItems ? { items: previous.items } : {}),
    ...(keepCustomer ? { customer: previous.customer } : {}),
  };
}

interface OrderPoolPageProps {
  currentUserId: number;
  currentUserName: string;
  /** Физическое удаление отменённого заказа из БД */
  isAdmin: boolean;
  /** Точка текущего пользователя из обёртки OrderPoolPageWrapper (без повторного /auth/me). */
  currentUserDepartmentId?: number | null;
}

export const OrderPoolPage: React.FC<OrderPoolPageProps> = ({
  currentUserId,
  currentUserName: _currentUserName,
  isAdmin,
  currentUserDepartmentId = null,
}) => {
  const navigate = useNavigate();
  const toast = useToastNotifications();
  const logger = useLogger('OrderPoolPage');
  const { requestReason, ReasonPromptModalElement } = useReasonPrompt();
  const { getPresets } = useReasonPresets();

  const [orders, setOrders] = useState<Order[]>([]);
  const [selectedOrder, setSelectedOrder] = useState<Order | null>(null);
  const [loading, setLoading] = useState(true);
  const [searchLoading, setSearchLoading] = useState(false);
  const [detailLoading, setDetailLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isInitialized, setIsInitialized] = useState(false);
  const [showFilesModal, setShowFilesModal] = useState(false);
  const [showPrepaymentModal, setShowPrepaymentModal] = useState(false);
  const [showPrepaymentDetailsModal, setShowPrepaymentDetailsModal] = useState(false);
  const [showSendPaymentLinkModal, setShowSendPaymentLinkModal] = useState(false);
  const [showCalculator, setShowCalculator] = useState(false);
  const [issuingOrderId, setIssuingOrderId] = useState<number | null>(null);
  const [allUsers, setAllUsers] = useState<Array<{ id: number; name: string }>>([]);
  const [operatorsToday, setOperatorsToday] = useState<Array<{ id: number; name: string }>>([]);
  const [assignableOnShift, setAssignableOnShift] = useState<AssignableUser[]>([]);
  const [assignableAll, setAssignableAll] = useState<AssignableUser[]>([]);
  const [departments, setDepartments] = useState<Department[]>([]);
  const [poolDepartmentId, setPoolDepartmentId] = useState<number | ''>('');
  const [myDepartmentId, setMyDepartmentId] = useState<number | null>(
    currentUserDepartmentId != null && Number(currentUserDepartmentId) > 0
      ? Number(currentUserDepartmentId)
      : null,
  );
  const poolDepartmentIdRef = useRef<number | ''>('');
  const [orderActivity, setOrderActivity] = useState<OrderActivityEvent[]>([]);
  const [notesDraft, setNotesDraft] = useState('');
  const [notesDirty, setNotesDirty] = useState(false);
  const [notesSaving, setNotesSaving] = useState(false);
  const [statusUpdatingOrderId, setStatusUpdatingOrderId] = useState<number | null>(null);
  const notesDirtyRef = useRef(false);
  const [activityLoading, setActivityLoading] = useState(false);
  const { statuses: orderStatuses } = useOrderStatuses();
  const [filters, dispatchFilters] = useReducer(orderPoolFiltersReducer, initialOrderPoolFilters);
  const orderIdsRef = useRef<Set<number>>(new Set());
  const ordersRef = useRef<Order[]>([]);
  const selectedOrderIdRef = useRef<number | null>(null);
  const searchBoxRef = useRef<HTMLInputElement>(null);
  const searchRequestSeqRef = useRef(0);
  const searchAbortControllerRef = useRef<AbortController | null>(null);
  const fullLoadsInFlightRef = useRef(0);
  const activityRequestSeqRef = useRef(0);
  const activityOrderIdRef = useRef<number | null>(null);
  const fullOrderCacheRef = useRef<Map<number, { order: Order; fetchedAt: number }>>(new Map());
  const fullOrderRequestSeqRef = useRef(0);

  ordersRef.current = orders;
  selectedOrderIdRef.current = selectedOrder?.id ?? null;
  poolDepartmentIdRef.current = poolDepartmentId;
  const searchInputRef = useRef(filters.searchInput);
  const searchTermRef = useRef(filters.searchTerm);
  searchInputRef.current = filters.searchInput;
  searchTermRef.current = filters.searchTerm;

  useEffect(() => {
    if (currentUserDepartmentId != null && Number(currentUserDepartmentId) > 0) {
      setMyDepartmentId(Number(currentUserDepartmentId));
    }
  }, [currentUserDepartmentId]);

  const getOrderTotal = useCallback((order: Order) => {
    return typeof order.totalAmount === 'number' && Number.isFinite(order.totalAmount)
      ? order.totalAmount
      : 0;
  }, []);

  const getOrderPrepayment = useCallback((order: Order) => {
    return parseNumberFlexible(order.prepaymentAmount ?? 0);
  }, []);

  const getOrderDebt = useCallback(
    (order: Order) => {
      const total = getOrderTotal(order);
      const paidPortion = collectedPrepaymentAmount(
        order.prepaymentAmount,
        order.prepaymentStatus,
        order.paymentMethod,
      );
      return Math.max(0, total - paidPortion);
    },
    [getOrderTotal],
  );

  const invalidateFullOrderCache = useCallback((orderId?: number) => {
    if (orderId == null) {
      fullOrderCacheRef.current.clear();
      return;
    }
    fullOrderCacheRef.current.delete(orderId);
  }, []);

  const updateOrderInList = useCallback((orderId: number, patch: Partial<Order>) => {
    fullOrderCacheRef.current.delete(orderId);
    setOrders((prev) => prev.map((o) => (o.id === orderId ? { ...o, ...patch } : o)));
    setSelectedOrder((prev) => (prev?.id === orderId ? { ...prev, ...patch } : prev));
  }, []);

  const loadOrders = useCallback(
    async (options: { activeOnly?: boolean; query?: string; soft?: boolean } = {}) => {
      const requestSeq = ++searchRequestSeqRef.current;
      if (searchAbortControllerRef.current) {
        searchAbortControllerRef.current.abort();
        searchAbortControllerRef.current = null;
      }
      const query = options.query?.trim();
      const isSearch = Boolean(query);
      const useSoftLoading = isSearch || options.soft === true;
      const isIncompleteOrderPrefix = Boolean(
        query && /^(?:#|ord|web|map|tg|site|site-ord|tg-ord)-?$/i.test(query),
      );
      const isIncompletePhone = Boolean(
        query &&
          !/^\d+$/.test(query) &&
          query.replace(/[\d\s+\-()./]/g, '').length === 0 &&
          query.replace(/\D/g, '').length < 7,
      );
      const isOrderNumberQuery = Boolean(
        query && /^(?:#|ORD-|WEB-|MAP-|TG-|site-ord-|tg-ord-)?\d+$/i.test(query),
      );
      const canSearch = Boolean(
        query &&
          !isIncompleteOrderPrefix &&
          !isIncompletePhone &&
          (isOrderNumberQuery || query.length >= 3),
      );
      if (query && !canSearch) {
        setOrders([]);
        setError(null);
        setSearchLoading(false);
        setLoading(false);
        return;
      }
      const controller = canSearch ? new AbortController() : null;
      if (controller) {
        searchAbortControllerRef.current = controller;
      }
      try {
        if (useSoftLoading) {
          setSearchLoading(true);
        } else {
          fullLoadsInFlightRef.current += 1;
          setLoading(true);
        }
        const deptId = poolDepartmentIdRef.current;
        const deptParam =
          deptId === '' ? undefined : { department_id: deptId };
        const res = canSearch
          ? await api.get<Order[]>('/orders/search', {
              params: { all: '1', light: '1', query, limit: String(ORDER_POOL_SEARCH_LIMIT), ...deptParam },
              signal: controller?.signal,
            })
          : await getOrders({
              all: true,
              poolActiveOnly: options.activeOnly ?? true,
              light: true,
              limit: 150,
              ...deptParam,
            });
        if (requestSeq !== searchRequestSeqRef.current) return;
        const list = res.data as Order[];
        orderIdsRef.current = new Set(list.map((o) => o.id));
        setOrders(list);
        setError(null);
        setSelectedOrder((prev) => mergeSelectedWithLightList(prev, list));
      } catch (err: any) {
        if (
          requestSeq !== searchRequestSeqRef.current ||
          err?.code === 'ERR_CANCELED' ||
          err?.name === 'CanceledError' ||
          err?.name === 'AbortError'
        ) {
          return;
        }
        logger.error('Failed to load orders for pool', err);
        setError('Не удалось загрузить заказы.');
      } finally {
        if (searchAbortControllerRef.current === controller) {
          searchAbortControllerRef.current = null;
        }
        if (useSoftLoading) {
          if (requestSeq === searchRequestSeqRef.current) {
            setSearchLoading(false);
          }
        } else {
          fullLoadsInFlightRef.current = Math.max(0, fullLoadsInFlightRef.current - 1);
          if (fullLoadsInFlightRef.current === 0) {
            setLoading(false);
          }
        }
      }
    },
    [logger],
  );

  const isPoolSearchActive = useCallback(
    () => Boolean(searchInputRef.current.trim() || searchTermRef.current.trim()),
    [],
  );

  const reloadPoolList = useCallback(
    (soft = true) => {
      const query = searchTermRef.current.trim();
      return loadOrders(query ? { query, soft } : { activeOnly: true, soft });
    },
    [loadOrders],
  );

  const loadFullOrder = useCallback(
    async (orderId: number, options: { force?: boolean } = {}) => {
      const currentInList = ordersRef.current.find((o) => o.id === orderId);
      const paymentMethod = currentInList?.paymentMethod;
      if (paymentMethod === 'telegram') {
        setDetailLoading(false);
        return null;
      }

      const cached = fullOrderCacheRef.current.get(orderId);
      if (!options.force && cached && Date.now() - cached.fetchedAt < FULL_ORDER_CACHE_TTL_MS) {
        setDetailLoading(false);
        setSelectedOrder((prev) => {
          if (prev?.id !== orderId) return prev;
          return notesDirtyRef.current && prev.notes != null
            ? { ...cached.order, notes: prev.notes }
            : cached.order;
        });
        return cached.order;
      }

      const requestSeq = ++fullOrderRequestSeqRef.current;
      try {
        setDetailLoading(true);
        const res = await getOrderById(orderId);
        const fullOrder = res.data;
        if (!fullOrder?.id) return null;

        const cache = fullOrderCacheRef.current;
        cache.set(orderId, { order: fullOrder, fetchedAt: Date.now() });
        if (cache.size > FULL_ORDER_CACHE_MAX) {
          const oldestKey = cache.keys().next().value;
          if (oldestKey != null) cache.delete(oldestKey);
        }

        if (requestSeq !== fullOrderRequestSeqRef.current) return fullOrder;
        if (selectedOrderIdRef.current === orderId) {
          setSelectedOrder((prev) => {
            if (prev?.id !== orderId) return prev;
            return notesDirtyRef.current && prev.notes != null
              ? { ...fullOrder, notes: prev.notes }
              : fullOrder;
          });
          if (!notesDirtyRef.current && typeof fullOrder.notes === 'string') {
            setNotesDraft(fullOrder.notes);
          }
        }
        setOrders((prev) => prev.map((o) => (o.id === orderId ? fullOrder : o)));
        return fullOrder;
      } catch (err) {
        if (requestSeq === fullOrderRequestSeqRef.current) {
          logger.error('Failed to load full order details', err);
        }
        return null;
      } finally {
        if (requestSeq === fullOrderRequestSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [logger],
  );

  const refreshOrdersInBackground = useCallback(async () => {
    if (isPoolSearchActive()) return;
    const requestSeq = searchRequestSeqRef.current;
    try {
      const deptId = poolDepartmentIdRef.current;
      const deptParam =
        deptId === '' ? undefined : { department_id: deptId };
      const res = await getOrders({ all: true, poolActiveOnly: true, light: true, limit: 150, ...deptParam });
      if (requestSeq !== searchRequestSeqRef.current || isPoolSearchActive()) return;
      const list = res.data as Order[];
      const prevIds = orderIdsRef.current;
      const newCount = list.filter((o) => !prevIds.has(o.id)).length;
      orderIdsRef.current = new Set(list.map((o) => o.id));
      setOrders(list);
      setSelectedOrder((prev) => mergeSelectedWithLightList(prev, list));
      const openId = selectedOrderIdRef.current;
      if (openId != null && list.some((o) => o.id === openId)) {
        void loadFullOrder(openId, { force: true });
      }
      if (newCount > 0) {
        toast.info(`Обновлён пул заказов: ${newCount} новых`);
      }
    } catch (err) {
      logger.error('Background refresh orders failed', err);
    }
  }, [isPoolSearchActive, loadFullOrder, logger, toast]);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      await loadOrders();
      if (!cancelled) setIsInitialized(true);
    })();
    getUsers()
      .then((res) => setAllUsers(res.data))
      .catch((err) => logger.error('Failed to load users', err));
    getDepartments()
      .then((res) => setDepartments(res.data ?? []))
      .catch(() => setDepartments([]));
    return () => {
      cancelled = true;
    };
  }, [loadOrders, logger]);

  useEffect(() => {
    if (!isInitialized) return;
    void reloadPoolList(true);
  }, [poolDepartmentId]); // eslint-disable-line react-hooks/exhaustive-deps

  const today = useMemo(() => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }, []);

  useEffect(() => {
    getOperatorsToday(today)
      .then((res) => setOperatorsToday(res.data ?? []))
      .catch(() => setOperatorsToday([]));
    getAssignableUsers({ date: today })
      .then((res) => {
        setAssignableOnShift(res.data?.onShift ?? []);
        setAssignableAll(res.data?.all ?? []);
      })
      .catch(() => {
        setAssignableOnShift([]);
        setAssignableAll([]);
      });
  }, [today]);

  const loadSelectedOrderActivity = useCallback(
    async (orderId: number, fallbackNotes = '') => {
      const requestSeq = ++activityRequestSeqRef.current;
      activityOrderIdRef.current = orderId;
      try {
        setActivityLoading(true);
        const res = await getOrderActivity(orderId);
        if (requestSeq !== activityRequestSeqRef.current) return;
        setOrderActivity(Array.isArray(res.data?.events) ? res.data.events : []);
        setNotesDraft((prev) => {
          if (notesDirtyRef.current && activityOrderIdRef.current === orderId) return prev;
          return typeof res.data?.notes === 'string' ? res.data.notes : '';
        });
      } catch (err) {
        if (requestSeq !== activityRequestSeqRef.current) return;
        logger.error('Failed to load order activity', err);
        setOrderActivity([]);
        setNotesDraft((prev) => {
          if (notesDirtyRef.current && activityOrderIdRef.current === orderId) return prev;
          return fallbackNotes;
        });
      } finally {
        if (requestSeq === activityRequestSeqRef.current) {
          setActivityLoading(false);
        }
      }
    },
    [logger],
  );

  const refreshSingleOrder = useCallback(
    async (orderId: number, fallbackNotes = '') => {
      invalidateFullOrderCache(orderId);
      await Promise.all([
        loadFullOrder(orderId, { force: true }),
        loadSelectedOrderActivity(orderId, fallbackNotes),
      ]);
    },
    [invalidateFullOrderCache, loadFullOrder, loadSelectedOrderActivity],
  );

  const handleExecutorChange = useCallback(
    async (orderId: number, itemId: number, executor_user_id: number | null) => {
      try {
        invalidateFullOrderCache(orderId);
        setOrders((prev) =>
          prev.map((o) => {
            if (o.id !== orderId || !Array.isArray(o.items)) return o;
            return {
              ...o,
              items: o.items.map((it) =>
                it.id === itemId ? { ...it, executor_user_id } : it,
              ),
            };
          }),
        );
        setSelectedOrder((prev) => {
          if (prev?.id !== orderId || !Array.isArray(prev.items)) return prev;
          return {
            ...prev,
            items: prev.items.map((it) =>
              it.id === itemId ? { ...it, executor_user_id } : it,
            ),
          };
        });
        await updateOrderItem(orderId, itemId, { executor_user_id });
        void refreshSingleOrder(orderId);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : 'Не удалось обновить исполнителя';
        toast.error('Ошибка', message);
        void refreshSingleOrder(orderId);
      }
    },
    [invalidateFullOrderCache, refreshSingleOrder, toast],
  );

  useEffect(() => {
    if (!selectedOrder?.id) {
      activityRequestSeqRef.current += 1;
      fullOrderRequestSeqRef.current += 1;
      activityOrderIdRef.current = null;
      notesDirtyRef.current = false;
      setNotesDirty(false);
      setDetailLoading(false);
      setOrderActivity([]);
      setNotesDraft('');
      return;
    }
    const orderId = selectedOrder.id;
    const fallbackNotes = selectedOrder.notes ?? '';
    notesDirtyRef.current = false;
    setNotesDirty(false);
    setNotesDraft(fallbackNotes);
    void loadFullOrder(orderId);
    if (!(activityLoading && activityOrderIdRef.current === orderId)) {
      void loadSelectedOrderActivity(orderId, fallbackNotes);
    }
  }, [selectedOrder?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const poolSyncRef = useRef<number>(0);
  useEffect(() => {
    if (!isInitialized) return;
    const pollMs = 8000;
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let inFlight = false;

    const persistLastSeen = (value: number) => {
      try {
        localStorage.setItem(ORDER_POOL_LAST_SEEN_KEY, String(value || Date.now()));
      } catch {
        /* ignore */
      }
    };

    const schedule = () => {
      if (cancelled) return;
      if (timer) clearTimeout(timer);
      if (typeof document !== 'undefined' && document.hidden) return;
      timer = setTimeout(runPoll, pollMs);
    };

    const runPoll = async () => {
      if (cancelled) return;
      if (typeof document !== 'undefined' && document.hidden) return;
      if (inFlight) {
        schedule();
        return;
      }
      inFlight = true;
      try {
        const { data } = await getOrderPoolSync();
        const at = data?.lastWebsiteOrderAt ?? 0;
        if (poolSyncRef.current === 0) {
          poolSyncRef.current = at;
          persistLastSeen(at);
        } else if (at > 0 && at !== poolSyncRef.current) {
          poolSyncRef.current = at;
          persistLastSeen(at);
          void refreshOrdersInBackground();
        }
      } catch {
        /* ignore poll errors */
      } finally {
        inFlight = false;
        schedule();
      }
    };

    const handleVisibility = () => {
      if (cancelled) return;
      if (document.hidden) {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      } else {
        void runPoll();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    void runPoll();
    return () => {
      cancelled = true;
      if (timer) clearTimeout(timer);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [isInitialized, refreshOrdersInBackground]);

  useEffect(() => {
    const t = setTimeout(
      () => dispatchFilters({ type: 'setSearchTerm', value: filters.searchInput.trim() }),
      280,
    );
    return () => clearTimeout(t);
  }, [filters.searchInput]);

  const handleSearchSubmit = useCallback(() => {
    dispatchFilters({ type: 'setSearchTerm', value: filters.searchInput.trim() });
  }, [filters.searchInput]);

  useEffect(() => {
    if (!isInitialized) return;
    const query = filters.searchTerm.trim();
    loadOrders(query ? { query } : { activeOnly: true, soft: true });
  }, [filters.searchTerm, isInitialized, loadOrders]);

  useEffect(() => {
    dispatchFilters({ type: 'resetVisible' });
  }, [
    filters.source,
    filters.cancelled,
    filters.assigned,
    filters.searchTerm,
    filters.quickFilter,
    filters.sortBy,
    filters.sortDirection,
  ]);

  const filteredOrders = useMemo(() => {
    const hasSearch = Boolean(filters.searchTerm?.trim());
    if (hasSearch) {
      return orders;
    }

    // Пул: бэкенд уже отдаёт activeOnly; не режем по жёстким 0/1
    // (на части БД «Ожидает»/«Оформлен» имеют другие id).
    let filtered = [...orders];

    if (filters.source !== 'all') {
      filtered = filtered.filter((o) => o.source === filters.source);
    }
    if (filters.cancelled !== 'all') {
      filtered = filtered.filter((o) => (o.is_cancelled === 1) === (filters.cancelled === 'cancelled'));
    }
    if (filters.assigned === 'mine') {
      filtered = filtered.filter((o) => getEffectiveResponsibleUserId(o) === currentUserId);
    } else if (filters.assigned !== 'all') {
      filtered = filtered.filter(
        (o) => (getEffectiveResponsibleUserId(o) != null) === (filters.assigned === 'assigned'),
      );
    }
    if (filters.quickFilter === 'debt') {
      filtered = filtered.filter((o) => getOrderDebt(o) > 0);
    } else if (filters.quickFilter === 'prepay') {
      filtered = filtered.filter((o) => getOrderPrepayment(o) > 0);
    } else if (filters.quickFilter === 'awaiting_payment') {
      filtered = filtered.filter((o) => isAwaitingOnlinePayment(o));
    }

    filtered.sort((a, b) => {
      let valA: string | number;
      let valB: string | number;

      if (filters.sortBy === 'created_at') {
        valA = new Date(a.created_at).getTime();
        valB = new Date(b.created_at).getTime();
      } else if (filters.sortBy === 'number') {
        valA = a.number || '';
        valB = b.number || '';
      } else {
        valA = getOrderTotal(a);
        valB = getOrderTotal(b);
      }

      if (valA < valB) return filters.sortDirection === 'asc' ? -1 : 1;
      if (valA > valB) return filters.sortDirection === 'asc' ? 1 : -1;
      return 0;
    });

    return filtered;
  }, [
    orders,
    currentUserId,
    filters.source,
    filters.cancelled,
    filters.assigned,
    filters.searchTerm,
    filters.quickFilter,
    filters.sortBy,
    filters.sortDirection,
    getOrderTotal,
    getOrderDebt,
    getOrderPrepayment,
  ]);

  const visibleOrders = useMemo(
    () => filteredOrders.slice(0, filters.visibleCount),
    [filteredOrders, filters.visibleCount],
  );
  const hasMoreOrders = visibleOrders.length < filteredOrders.length;

  const usersMap = useMemo(() => {
    const map = new Map<number, string>();
    for (const user of allUsers) {
      map.set(user.id, user.name);
    }
    return map;
  }, [allUsers]);

  const statusesMap = useMemo(() => {
    const map = new Map<number, OrderStatus>();
    for (const status of orderStatuses) {
      map.set(Number(status.id), status);
    }
    return map;
  }, [orderStatuses]);

  const searchHint = useMemo(() => {
    const query = filters.searchInput.trim();
    if (!query) return null;
    if (/^(?:#|ord|web|map|tg|site|site-ord|tg-ord)-?$/i.test(query)) {
      return 'Допишите цифры номера заказа (например, 10104 или WEB-0042)';
    }
    if (
      !/^\d+$/.test(query) &&
      query.replace(/[\d\s+\-()./]/g, '').length === 0 &&
      query.replace(/\D/g, '').length < 7
    ) {
      return 'Для поиска по телефону введите минимум 7 цифр';
    }
    if (!/^(?:#|ORD-|WEB-|MAP-|TG-|site-ord-|tg-ord-)?\d+$/i.test(query) && query.length < 3) {
      return 'Введите от 3 символов или номер заказа';
    }
    return null;
  }, [filters.searchInput]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const hasModalOpen =
        showFilesModal ||
        showPrepaymentModal ||
        showPrepaymentDetailsModal ||
        showSendPaymentLinkModal ||
        showCalculator;
      if (hasModalOpen) return;

      const target = event.target as HTMLElement | null;
      const tag = target?.tagName;
      const isEditable =
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        Boolean(target?.isContentEditable);

      if (event.key === '/' && !isEditable) {
        event.preventDefault();
        searchBoxRef.current?.focus();
        searchBoxRef.current?.select();
        return;
      }

      if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && !isEditable) {
        if (visibleOrders.length === 0) return;
        event.preventDefault();
        const currentIndex = visibleOrders.findIndex((o) => o.id === selectedOrderIdRef.current);
        let nextIndex = 0;
        if (event.key === 'ArrowDown') {
          nextIndex = currentIndex < 0 ? 0 : Math.min(currentIndex + 1, visibleOrders.length - 1);
        } else {
          nextIndex = currentIndex <= 0 ? 0 : currentIndex - 1;
        }
        const nextOrder = visibleOrders[nextIndex];
        if (!nextOrder) return;
        setSelectedOrder(nextOrder);
        requestAnimationFrame(() => {
          document
            .querySelector(`[data-order-id="${nextOrder.id}"]`)
            ?.scrollIntoView({ block: 'nearest' });
        });
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    visibleOrders,
    showFilesModal,
    showPrepaymentModal,
    showPrepaymentDetailsModal,
    showSendPaymentLinkModal,
    showCalculator,
  ]);

  const filterCounts = useMemo(() => {
    let base = [...orders];
    if (filters.source !== 'all') {
      base = base.filter((o) => o.source === filters.source);
    }
    if (filters.searchTerm.trim()) {
      const q = filters.searchTerm.trim().toLowerCase();
      base = base.filter(
        (o) =>
          (o.number || '').toLowerCase().includes(q) ||
          (o.customerName || '').toLowerCase().includes(q) ||
          (o.customerPhone || '').toLowerCase().includes(q),
      );
    }
    return {
      notAssigned: base.filter((o) => getEffectiveResponsibleUserId(o) == null && o.is_cancelled !== 1).length,
      assigned: base.filter((o) => getEffectiveResponsibleUserId(o) != null && o.is_cancelled !== 1).length,
      mine: base.filter((o) => getEffectiveResponsibleUserId(o) === currentUserId && o.is_cancelled !== 1).length,
      cancelled: base.filter((o) => o.is_cancelled === 1).length,
      debt: base.filter((o) => getOrderDebt(o) > 0 && o.is_cancelled !== 1).length,
      prepay: base.filter((o) => getOrderPrepayment(o) > 0 && o.is_cancelled !== 1).length,
      awaitingPayment: base.filter((o) => isAwaitingOnlinePayment(o) && o.is_cancelled !== 1).length,
    };
  }, [orders, currentUserId, filters.source, filters.searchTerm, getOrderDebt, getOrderPrepayment]);

  const poolSummary = useMemo(() => {
    let open = 0;
    let mine = 0;
    let awaiting = 0;
    let debt = 0;
    let debtCount = 0;
    const pointsMap = new Map<
      string,
      {
        label: string;
        variant: 'pickup' | 'shipping' | 'other';
        count: number;
        firstOrder: Order;
        departmentId: number | null;
      }
    >();

    orders.forEach((order) => {
      if (order.is_cancelled === 1) return;
      const respId = getEffectiveResponsibleUserId(order);
      if (respId == null) open += 1;
      if (respId === currentUserId) mine += 1;
      if (isAwaitingOnlinePayment(order)) awaiting += 1;
      const orderDebt = getOrderDebt(order);
      if (orderDebt > 0) {
        debt += orderDebt;
        debtCount += 1;
      }

      const chip = getPoolFulfillmentChip(order);
      const fallback = !chip && order.fulfillment_department_name
        ? shortPickupPointName(order.fulfillment_department_name, order.fulfillment_department_code)
          ?? order.fulfillment_department_name
        : null;
      const label = chip?.pointName || fallback;
      if (!label) return;
      const variant = chip?.variant ?? 'pickup';
      const existing = pointsMap.get(label);
      if (existing) {
        existing.count += 1;
      } else {
        pointsMap.set(label, {
          label,
          variant,
          count: 1,
          firstOrder: order,
          departmentId:
            order.fulfillment_department_id != null && Number.isFinite(Number(order.fulfillment_department_id))
              ? Number(order.fulfillment_department_id)
              : null,
        });
      }
    });

    const byPoint = Array.from(pointsMap.values()).sort((a, b) => b.count - a.count);
    return { open, mine, awaiting, debt, debtCount, byPoint };
  }, [orders, currentUserId, getOrderDebt]);

  const poolFilterLabel = useMemo(() => {
    const departmentName = poolDepartmentId === ''
      ? ''
      : departments.find((department) => department.id === poolDepartmentId)?.name || '';
    return [describeOrderPoolFilter(filters), departmentName ? `точка ${departmentName}` : '']
      .filter(Boolean)
      .join(' · ');
  }, [filters, poolDepartmentId, departments]);

  const handleCopyPhone = useCallback(
    (phone: string) => {
      void navigator.clipboard.writeText(phone).then(
        () => toast.success('Телефон скопирован', phone),
        () => toast.error('Не удалось скопировать'),
      );
    },
    [toast],
  );

  const handleAssignToMe = useCallback(
    async (orderNumber: string) => {
      const ord = ordersRef.current.find((o) => o.number === orderNumber);
      if (ord && !isPoolOrderStatusId(Number(ord.status))) {
        toast.error('Нельзя переназначить', 'Переназначить можно только заказ в статусе «Ожидает» или «Оформлен».');
        return;
      }
      try {
        await reassignOrderByNumber(orderNumber, currentUserId);
        toast.success('Заказ назначен вам!', `Заказ ${orderNumber} успешно назначен.`);
        if (ord) {
          invalidateFullOrderCache(ord.id);
        }
        setOrders((prev) => {
          const o = prev.find((x) => x.number === orderNumber);
          if (!o) return prev;
          return prev.map((x) =>
            x.id === o.id ? { ...x, userId: currentUserId, responsible_user_id: currentUserId } : x,
          );
        });
        setSelectedOrder((prev) => {
          if (!prev || prev.number !== orderNumber) return prev;
          return { ...prev, userId: currentUserId, responsible_user_id: currentUserId };
        });
      } catch (err) {
        logger.error('Failed to assign order', err);
        toast.error('Ошибка назначения', (err as Error).message);
      }
    },
    [currentUserId, invalidateFullOrderCache, toast, logger],
  );

  const handleTakeOrder = useCallback(
    (order: Order) => {
      if (order.number) void handleAssignToMe(order.number);
    },
    [handleAssignToMe],
  );

  const handleReassignTo = useCallback(
    async (orderNumber: string, userId: number) => {
      const ord = ordersRef.current.find((o) => o.number === orderNumber);
      if (ord && !isPoolOrderStatusId(Number(ord.status))) {
        toast.error('Нельзя переназначить', 'Переназначить можно только заказ в статусе «Ожидает» или «Оформлен».');
        return;
      }
      try {
        await reassignOrderByNumber(orderNumber, userId);
        const name = usersMap.get(userId) ?? 'оператору';
        toast.success('Заказ переназначен', `Заказ ${orderNumber} назначен ${name}.`);
        if (ord) updateOrderInList(ord.id, { userId, responsible_user_id: userId });
      } catch (err) {
        logger.error('Failed to reassign order', err);
        toast.error('Ошибка переназначения', (err as Error).message);
      }
    },
    [usersMap, toast, logger, updateOrderInList],
  );

  const handleReturnToPool = useCallback(
    async (orderNumber: string) => {
      const ord = ordersRef.current.find((o) => o.number === orderNumber);
      if (ord && !isPoolOrderStatusId(Number(ord.status))) {
        toast.error('Нельзя вернуть в пул', 'Вернуть в пул можно только заказ в статусе «Ожидает» или «Оформлен».');
        return;
      }
      try {
        await unassignOrderByNumber(orderNumber);
        toast.success('Заказ возвращён в пул', `Заказ ${orderNumber} теперь без ответственного.`);
        if (ord) {
          updateOrderInList(ord.id, {
            userId: null as unknown as number,
            responsible_user_id: null as unknown as number,
            is_cancelled: 0,
          });
        }
      } catch (err) {
        logger.error('Failed to return order to pool', err);
        toast.error('Ошибка возврата в пул', (err as Error).message);
      }
    },
    [toast, logger, updateOrderInList],
  );

  const issuingRef = useRef(false);
  const handleIssueOrder = useCallback(
    async (orderId: number) => {
      if (issuingRef.current) return;
      issuingRef.current = true;
      setIssuingOrderId(orderId);
      try {
        const d = new Date();
        const issueDate = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
        const { data } = await issueOrder(orderId, issueDate);
        toast.success('Заказ выдан', 'Долг закрыт, заказ переведён в «Выдан»');
        const order = ordersRef.current.find((o) => o.id === orderId);
        const total = order ? getOrderAmounts(order).total : 0;
        const saved = data as Partial<Order> | undefined;
        updateOrderInList(orderId, {
          status: (saved?.status ?? completedOrderStatusId()) as Order['status'],
          prepaymentAmount: saved?.prepaymentAmount ?? order?.prepaymentAmount ?? total,
          prepaymentStatus: saved?.prepaymentStatus ?? order?.prepaymentStatus ?? 'paid',
          paymentMethod: saved?.paymentMethod ?? order?.paymentMethod ?? 'offline',
          prepaymentUpdatedAt: saved?.prepaymentUpdatedAt ?? order?.prepaymentUpdatedAt,
        });
      } catch (err: unknown) {
        logger.error('Issue order failed', err);
        const message = err instanceof Error ? err.message : 'Не удалось выдать заказ';
        toast.error('Ошибка', message);
      } finally {
        issuingRef.current = false;
        setIssuingOrderId(null);
      }
    },
    [toast, logger, updateOrderInList],
  );

  const handleCancelOnline = useCallback(
    async (orderId: number) => {
      try {
        const reason = await requestReason({
          title: 'Причина отмены онлайн-заказа',
          placeholder: 'Укажите причину отмены онлайн-заказа',
          presets: getPresets('online_cancel'),
          confirmText: 'Отменить заказ',
          rememberKey: 'order_online_cancel_reason',
        });
        if (!reason) return;
        const { data } = await cancelOnlineOrder(orderId, reason);
        toast.success('Заказ отменён', 'Заказ переведён в статус «Отменён».');
        updateOrderInList(orderId, {
          is_cancelled: 1,
          status: Number(data?.status ?? 0) as Order['status'],
          userId: null as unknown as number,
          responsible_user_id: null as unknown as number,
        });
      } catch (err) {
        logger.error('Failed to cancel online order', err);
        toast.error('Ошибка отмены', (err as Error).message);
      }
    },
    [toast, logger, updateOrderInList, requestReason, getPresets],
  );

  const handlePermanentDelete = useCallback(
    async (orderId: number) => {
      try {
        const reason = await requestReason({
          title: 'Удаление отменённого заказа из базы',
          placeholder: 'Причина окончательного удаления записи (доступно только администратору)',
          presets: getPresets('delete'),
          confirmText: 'Удалить из базы',
          rememberKey: 'order_permanent_delete_reason',
        });
        if (!reason) return;
        await deleteOrder(orderId, reason);
        invalidateFullOrderCache(orderId);
        toast.success('Удалено', 'Запись заказа удалена из базы');
        setOrders((prev) => prev.filter((o) => o.id !== orderId));
        setSelectedOrder((prev) => (prev?.id === orderId ? null : prev));
      } catch (err: unknown) {
        const ax = err as { response?: { data?: { error?: string } }; message?: string };
        const msg = ax?.response?.data?.error ?? ax?.message ?? 'Не удалось удалить заказ';
        logger.error('Failed to permanently delete order', err);
        toast.error('Ошибка', msg);
      }
    },
    [invalidateFullOrderCache, toast, logger, requestReason, getPresets],
  );

  const handlePrepaymentCreated = useCallback(
    async (
      amount: number,
      _email: string,
      paymentMethod: 'online' | 'offline' | 'telegram',
      assignToMe?: boolean,
    ) => {
      if (!selectedOrder) return;
      try {
        const method = paymentMethod === 'telegram' ? 'online' : paymentMethod;
        const { data } = await createPrepaymentLink(selectedOrder.id, amount, method, assignToMe);
        const saved = data as Order;
        toast.success(
          'Успешно',
          selectedOrder.payment_channel === 'invoice'
            ? 'Оплата по счёту зачтена в баланс юрлица'
            : 'Предоплата обновлена',
        );
        const patch: Partial<Order> = {
          prepaymentAmount: saved?.prepaymentAmount ?? amount,
          paymentMethod: saved?.paymentMethod ?? method,
          prepaymentStatus: saved?.prepaymentStatus ?? (method === 'online' ? 'pending' : 'paid'),
          prepaymentUpdatedAt: saved?.prepaymentUpdatedAt ?? undefined,
        };
        if (assignToMe) {
          patch.userId = currentUserId;
          patch.responsible_user_id = currentUserId;
        }
        updateOrderInList(selectedOrder.id, patch);
      } catch (err: unknown) {
        logger.error('Prepayment failed', err);
        const message = err instanceof Error ? err.message : 'Не удалось обновить предоплату';
        toast.error('Ошибка', message);
        throw err;
      }
    },
    [selectedOrder, currentUserId, toast, logger, updateOrderInList],
  );

  const handleRemovePrepayment = useCallback(
    async (orderId: number) => {
      if (!window.confirm('Удалить предоплату по заказу?')) return;
      try {
        await createPrepaymentLink(orderId, 0, 'offline');
        toast.success('Успешно', 'Предоплата удалена');
        updateOrderInList(orderId, {
          prepaymentAmount: 0,
          prepaymentStatus: undefined,
          paymentMethod: undefined,
        });
      } catch (err: unknown) {
        logger.error('Remove prepayment failed', err);
        const message = err instanceof Error ? err.message : 'Не удалось удалить предоплату';
        toast.error('Ошибка', message);
      }
    },
    [toast, logger, updateOrderInList],
  );

  const handleSaveNotes = useCallback(async () => {
    if (!selectedOrder) return;
    try {
      setNotesSaving(true);
      await updateOrderNotes(selectedOrder.id, notesDraft.trim() ? notesDraft : null);
      notesDirtyRef.current = false;
      setNotesDirty(false);
      updateOrderInList(selectedOrder.id, { notes: notesDraft.trim() ? notesDraft : '' });
      await loadSelectedOrderActivity(selectedOrder.id, notesDraft.trim() ? notesDraft : '');
      toast.success('Сохранено', 'Примечания обновлены');
    } catch (err: unknown) {
      logger.error('Failed to save notes', err);
      const message = err instanceof Error ? err.message : 'Не удалось сохранить примечания';
      toast.error('Ошибка', message);
    } finally {
      setNotesSaving(false);
    }
  }, [selectedOrder, notesDraft, updateOrderInList, loadSelectedOrderActivity, toast, logger]);

  const formatActivityDate = useCallback((value?: string) => {
    if (!value) return '—';
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return value;
    const time = d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
    const today = new Date();
    if (d.toDateString() === today.toDateString()) return time;
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    return `${day}.${month} ${time}`;
  }, []);

  useEffect(() => {
    setShowCalculator(false);
  }, [selectedOrder?.id]);

  const handleAddPoolItem = useCallback(
    async (item: Parameters<typeof addOrderItem>[1]) => {
      if (!selectedOrder) return;
      try {
        await addOrderItem(selectedOrder.id, item);
        toast.success('Позиция добавлена', 'Новая строка записана в заказ');
        setShowCalculator(false);
        await refreshSingleOrder(selectedOrder.id, selectedOrder.notes || '');
      } catch (err: unknown) {
        const response = (err as { response?: { data?: { error?: string } } })?.response?.data?.error;
        const message = response || (err instanceof Error ? err.message : 'Не удалось добавить позицию');
        toast.error('Ошибка', message);
      }
    },
    [refreshSingleOrder, selectedOrder, toast],
  );

  const pickupStatusOptions = useMemo(() => {
    const allowedCodes: OrderStatusCode[] = ['at_pickup', 'picked_up'];
    return allowedCodes
      .map((code) => {
        const row = orderStatuses.find((status) => resolveOrderStatusCode(status) === code);
        if (!row) return null;
        return {
          code,
          id: Number(row.id),
          name: row.name?.trim() || orderStatusCodeName(code),
        };
      })
      .filter((item): item is { code: OrderStatusCode; id: number; name: string } => item !== null);
  }, [orderStatuses]);

  const handlePickupStatusChange = useCallback(
    async (nextStatusId: number) => {
      if (!selectedOrder) return;
      if (selectedOrder.is_cancelled === 1 || isCompletedOrderStatusId(Number(selectedOrder.status))) {
        return;
      }
      const target = pickupStatusOptions.find((item) => item.id === Number(nextStatusId));
      if (!target) return;
      if (Number(selectedOrder.status) === target.id) return;

      const currentRow = orderStatuses.find((s) => Number(s.id) === Number(selectedOrder.status));
      const currentCode = resolveOrderStatusCode(currentRow ?? { id: Number(selectedOrder.status) }, orderStatuses);
      const isEarlyStage =
        currentCode === 'waiting' || currentCode === 'placed' || currentCode === 'in_work';
      if (isEarlyStage) {
        const currentLabel = currentRow?.name?.trim() || 'текущий статус';
        const confirmed = window.confirm(
          `Заказ ${selectedOrder.number || `#${selectedOrder.id}`} сейчас в статусе «${currentLabel}». Отметить как «${target.name}»?`,
        );
        if (!confirmed) return;
      }

      try {
        setStatusUpdatingOrderId(selectedOrder.id);
        const res = await updateOrderStatus(selectedOrder.id, target.id);
        const updatedStatus = Number(res?.data?.status ?? target.id);
        updateOrderInList(selectedOrder.id, { status: updatedStatus });
        if (target.code === 'picked_up' && selectedOrder.source === 'website') {
          toast.success(
            `Статус: «${target.name}»`,
            'Письмо о готовности поставлено в очередь (уйдёт за 24 ч до даты или сразу).',
          );
        } else {
          toast.success('Статус обновлён', `Установлен статус «${target.name}».`);
        }
        void refreshSingleOrder(selectedOrder.id, selectedOrder.notes || '');
      } catch (err: unknown) {
        logger.error('Failed to update pickup status in order pool', err);
        const message = err instanceof Error ? err.message : 'Не удалось обновить статус заказа';
        toast.error('Ошибка', message);
      } finally {
        setStatusUpdatingOrderId((prev) => (prev === selectedOrder.id ? null : prev));
      }
    },
    [
      refreshSingleOrder,
      logger,
      orderStatuses,
      pickupStatusOptions,
      selectedOrder,
      toast,
      updateOrderInList,
    ],
  );

  const selectedCurrentStatusCode = useMemo(() => {
    if (!selectedOrder) return null;
    const row = orderStatuses.find((s) => Number(s.id) === Number(selectedOrder.status));
    return resolveOrderStatusCode(row ?? { id: Number(selectedOrder.status) }, orderStatuses);
  }, [orderStatuses, selectedOrder]);

  const itemCountLabel = (count: number) => {
    const n10 = count % 10;
    const n100 = count % 100;
    if (n10 === 1 && n100 !== 11) return 'позиция';
    if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return 'позиции';
    return 'позиций';
  };

  if (loading) {
    return (
      <div className="order-pool-page order-pool-page--loading">
        <PoolLoader label="Загружаем пул заказов" />
      </div>
    );
  }
  if (error) return <div className="error-message">{error}</div>;

  const selectedDebt = selectedOrder ? getOrderDebt(selectedOrder) : 0;
  const selectedPrepay = selectedOrder ? getOrderPrepayment(selectedOrder) : 0;
  const selectedTotal = selectedOrder ? getOrderTotal(selectedOrder) : 0;

  const selectedCanChangePickupStatus = Boolean(
    selectedOrder &&
      selectedOrder.is_cancelled !== 1 &&
      !isCompletedOrderStatusId(Number(selectedOrder.status)) &&
      pickupStatusOptions.length > 0,
  );
  const isUpdatingSelectedStatus = Boolean(
    selectedOrder && statusUpdatingOrderId === selectedOrder.id,
  );

  const selectedItemCount = selectedOrder?.items?.length ?? 0;
  const lineAccess = selectedOrder
    ? websiteWaitingLineAccess(selectedOrder, orderStatuses)
    : { kind: 'other' as const };

  return (
    <div className="order-pool-page">
      <div className="order-pool-workspace">
        <div className="order-pool-sidebar">
          <header className="pool-heading">
            <button
              type="button"
              className="pool-heading__back"
              onClick={() => navigate('/')}
              title="Вернуться назад"
              aria-label="Назад"
            >
              <AppIcon name="arrow-left" size="xs" />
            </button>
            <div className="pool-heading__title">
              <h1>Пул заказов</h1>
              <span className="pool-heading__count">{filteredOrders.length}</span>
            </div>
            <div className="pool-heading__controls">
              {departments.length > 0 ? (
                <label className="order-pool-department-filter" title="Фильтр по точке выдачи">
                  <AppIcon name="building" size="xs" />
                  <select
                    aria-label="Точка выдачи"
                    value={poolDepartmentId === '' ? '' : String(poolDepartmentId)}
                    onChange={(e) => {
                      const v = e.target.value;
                      setPoolDepartmentId(v === '' ? '' : Number(v));
                    }}
                  >
                    <option value="">Все точки</option>
                    {departments.map((d) => (
                      <option key={d.id} value={d.id}>
                        {myDepartmentId != null && d.id === myDepartmentId ? `${d.name} (моя)` : d.name}
                      </option>
                    ))}
                  </select>
                </label>
              ) : null}
              <button
                type="button"
                className="pool-heading__refresh"
                title="Обновить список"
                aria-label="Обновить список"
                disabled={searchLoading}
                onClick={() => void reloadPoolList(true)}
              >
                <AppIcon name="refresh" size="xs" />
              </button>
            </div>
          </header>

          <OrderPoolFilters
            filters={filters}
            dispatchFilters={dispatchFilters}
            searchLoading={searchLoading}
            counts={filterCounts}
            searchInputRef={searchBoxRef}
            onSearchSubmit={handleSearchSubmit}
            searchHint={searchHint}
          />

          <OrderPoolList
            orders={visibleOrders}
            selectedOrderId={selectedOrder?.id}
            currentUserId={currentUserId}
            statuses={orderStatuses}
            statusesMap={statusesMap}
            usersMap={usersMap}
            onSelect={setSelectedOrder}
            onTakeOrder={handleTakeOrder}
            onCopyPhone={handleCopyPhone}
            searchLoading={searchLoading}
            emptyHint={searchHint ?? undefined}
            getOrderDebt={getOrderDebt}
            getOrderTotal={getOrderTotal}
          />

          {hasMoreOrders && (
            <div className="order-list-load-more">
              <button
                type="button"
                className="lg-btn load-more-btn"
                onClick={() => dispatchFilters({ type: 'increaseVisible', step: 100 })}
              >
                Показать ещё ({filteredOrders.length - visibleOrders.length})
              </button>
            </div>
          )}
        </div>

        <div className="order-pool-detail">
          {selectedOrder ? (
            <>
              <OrderPoolDetailHeader
                order={selectedOrder}
                currentUserId={currentUserId}
                prepay={selectedPrepay}
                debt={selectedDebt}
                detailLoading={detailLoading}
                onCopyPaymentUrl={() => {
                  void navigator.clipboard.writeText(selectedOrder.paymentUrl || '').then(
                    () => toast.success('Ссылка скопирована'),
                    () => toast.error('Не удалось скопировать'),
                  );
                }}
                allUsers={allUsers}
                assignableOnShift={assignableOnShift}
                assignableAll={assignableAll}
                departments={departments}
                assignableDate={today}
                onResponsibleChange={(userId) => {
                  if (userId == null) {
                    handleReturnToPool(selectedOrder.number!);
                  } else {
                    handleReassignTo(selectedOrder.number!, userId);
                  }
                }}
                onTransferred={(updated) => {
                  updateOrderInList(updated.id, updated);
                  setSelectedOrder(updated);
                  toast.success('Готово', 'Заказ передан');
                  if (poolDepartmentIdRef.current !== '') {
                    void reloadPoolList(true);
                  } else {
                    void refreshSingleOrder(updated.id, updated.notes || '');
                  }
                }}
                onTransferError={(msg) => toast.error('Ошибка', msg)}
                onAssignToMe={() => handleAssignToMe(selectedOrder.number!)}
                onShowFiles={() => setShowFilesModal(true)}
                onShowPrepayment={() => setShowPrepaymentModal(true)}
                onSendPaymentLink={() => setShowSendPaymentLinkModal(true)}
                onRemovePrepayment={() => handleRemovePrepayment(selectedOrder.id)}
                onIssueOrder={() => handleIssueOrder(selectedOrder.id)}
                onCancelOrder={() => handleCancelOnline(selectedOrder.id)}
                onPermanentDelete={() => handlePermanentDelete(selectedOrder.id)}
                onCopyPhone={handleCopyPhone}
                showRemovePrepayment={selectedPrepay > 0}
                showIssueOrder={
                  selectedOrder.is_cancelled !== 1 &&
                  (selectedDebt > 0 ||
                    (selectedPrepay >= selectedTotal && selectedTotal > 0)) &&
                  !isCompletedOrderStatusId(Number(selectedOrder.status))
                }
                showCancelOrder={
                  isPoolOrderStatusId(Number(selectedOrder.status)) &&
                  selectedOrder.is_cancelled !== 1
                }
                showPermanentDelete={isAdmin && selectedOrder.is_cancelled === 1}
                issuing={issuingOrderId === selectedOrder.id}
                statusLabel={statusesMap.get(Number(selectedOrder.status))?.name}
                onCustomerNoteSaved={(customerId, notes) => {
                  const nextNotes = notes.trim() || undefined;
                  setSelectedOrder((prev) => {
                    if (!prev || prev.customer_id !== customerId) return prev;
                    return {
                      ...prev,
                      customer: {
                        ...(prev.customer ?? {
                          id: customerId,
                          type: 'individual' as const,
                          created_at: '',
                          updated_at: '',
                        }),
                        notes: nextNotes,
                      },
                    };
                  });
                  setOrders((prev) =>
                    prev.map((o) => {
                      if (o.customer_id !== customerId) return o;
                      invalidateFullOrderCache(o.id);
                      return {
                        ...o,
                        customer: {
                          ...(o.customer ?? {
                            id: customerId,
                            type: 'individual' as const,
                            created_at: '',
                            updated_at: '',
                          }),
                          notes: nextNotes,
                        },
                      };
                    }),
                  );
                  toast.success('Заметка по клиенту сохранена');
                }}
                onCustomerNoteError={(msg) => toast.error('Ошибка', msg)}
              >
                {orderStatuses.length > 0 && (
                  <div className="order-pool-status">
                    <div className="order-pool-status__header">
                      <div className="order-pool-status__label">Статус заказа</div>
                      {selectedCanChangePickupStatus && (
                        <div className="order-pool-status__actions" role="group" aria-label="Статусы получения на ПВЗ">
                          {pickupStatusOptions.map((option) => {
                            const isCurrent = selectedCurrentStatusCode === option.code;
                            const isPrimary = option.code === 'picked_up' && !isCurrent;
                            return (
                              <button
                                key={option.code}
                                type="button"
                                className={[
                                  'order-pool-status__btn',
                                  isCurrent ? 'is-current' : '',
                                  isPrimary ? 'is-primary' : '',
                                ].filter(Boolean).join(' ')}
                                disabled={isCurrent || isUpdatingSelectedStatus}
                                onClick={() => {
                                  void handlePickupStatusChange(option.id);
                                }}
                              >
                                {isUpdatingSelectedStatus && !isCurrent ? 'Сохраняем…' : option.name}
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                    <StatusTrack
                      statuses={orderStatuses}
                      currentStatusId={Number(selectedOrder.status)}
                      onStatusChange={selectedCanChangePickupStatus ? handlePickupStatusChange : undefined}
                      clickableCodes={selectedCanChangePickupStatus ? ['at_pickup', 'picked_up'] : undefined}
                      disabled={isUpdatingSelectedStatus}
                      createdAt={selectedOrder.created_at ?? (selectedOrder as { createdAt?: string }).createdAt}
                      readyAt={
                        selectedOrder.actualCompletion
                        ?? (selectedOrder as { readyAt?: string | null }).readyAt
                        ?? null
                      }
                    />
                    {selectedCanChangePickupStatus && selectedOrder.source === 'website' ? (
                      <div className="order-pool-status__hint">
                        Для заказов с сайта «Получен в ПВЗ» ставит письмо о готовности в очередь (за 24 ч до плановой даты).
                      </div>
                    ) : null}
                    {(selectedOrder.items?.length ?? 0) === 0 ? (
                      <div className="order-status-timeline__empty">Пока нет позиций</div>
                    ) : null}
                  </div>
                )}

                <div className="pool-passport__section-row">
                  <div className="pool-passport__section">
                    Состав
                    {selectedItemCount > 0
                      ? ` · ${selectedItemCount} ${itemCountLabel(selectedItemCount)}`
                      : ''}
                  </div>
                  {lineAccess.kind === 'open' ? (
                    <button
                      type="button"
                      className="lg-btn"
                      onClick={() => setShowCalculator(true)}
                    >
                      Добавить продукт
                    </button>
                  ) : null}
                </div>
                {lineAccess.kind === 'blocked' ? (
                  <p className="pool-line-lock">{lineAccess.reason}</p>
                ) : null}
                <OrderContent
                  order={selectedOrder}
                  onLoadOrders={() => {
                    void refreshSingleOrder(selectedOrder.id, selectedOrder.notes || '');
                  }}
                  readOnly
                  allowDelete={lineAccess.kind === 'open'}
                  operatorsToday={operatorsToday.length > 0 ? operatorsToday : allUsers}
                  assignableOnShift={assignableOnShift.length > 0 ? assignableOnShift : undefined}
                  assignableAll={assignableAll.length > 0 ? assignableAll : undefined}
                  onExecutorChange={handleExecutorChange}
                />

                {(() => {
                  const amounts = getOrderAmounts(selectedOrder);
                  return (
                    <>
                      <OrderBonusControl
                        orderId={selectedOrder.id}
                        customerId={selectedOrder.customer_id}
                        subtotal={amounts.subtotal}
                        discountPercent={amounts.discountPercent}
                        bonusSpent={amounts.bonusSpent}
                        paymentChannel={selectedOrder.payment_channel}
                        isCancelled={selectedOrder.is_cancelled === 1}
                        isCompleted={isCompletedOrderStatusId(Number(selectedOrder.status))}
                        onUpdated={() => {
                          void refreshSingleOrder(selectedOrder.id, selectedOrder.notes || '');
                        }}
                        onSuccess={(msg) => toast.success('Бонусы', msg)}
                        onError={(msg) => toast.error('Ошибка', msg)}
                      />
                      <OrderPromoCodeControl
                        orderId={selectedOrder.id}
                        discountPercent={amounts.discountPercent}
                        bonusSpent={amounts.bonusSpent}
                        isCancelled={selectedOrder.is_cancelled === 1}
                        isCompleted={isCompletedOrderStatusId(Number(selectedOrder.status))}
                        onUpdated={() => {
                          void refreshSingleOrder(selectedOrder.id, selectedOrder.notes || '');
                        }}
                        onSuccess={(msg) => toast.success('Промокод', msg)}
                        onError={(msg) => toast.error('Ошибка', msg)}
                      />
                      <OrderTotal
                        subtotal={amounts.subtotal}
                        discountAmount={amounts.discountAmount}
                        discountPercent={amounts.discountPercent}
                        bonusSpent={amounts.bonusSpent}
                        total={amounts.total}
                        debt={amounts.debt}
                        taxRate={0}
                        prepaymentAmount={selectedOrder.prepaymentAmount}
                        prepaymentStatus={selectedOrder.prepaymentStatus}
                        paymentMethod={selectedOrder.paymentMethod}
                        variant="passport"
                      />
                    </>
                  );
                })()}
              </OrderPoolDetailHeader>

              <div className="order-activity-panel pool-notes">
                <div className="order-activity-panel__header">
                  <h3>Примечания</h3>
                  <button
                    type="button"
                    className={`lg-btn ${notesDirty ? 'lg-btn--primary' : ''}`}
                    onClick={() => void handleSaveNotes()}
                    disabled={!notesDirty || notesSaving}
                    title="Сохранить (Ctrl+Enter)"
                  >
                    {notesSaving ? 'Сохранение...' : 'Сохранить'}
                  </button>
                </div>
                <textarea
                  className="order-activity-panel__notes"
                  value={notesDraft}
                  onChange={(e) => {
                    notesDirtyRef.current = true;
                    setNotesDirty(true);
                    setNotesDraft(e.target.value);
                  }}
                  onKeyDown={(e) => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && notesDirty && !notesSaving) {
                      e.preventDefault();
                      void handleSaveNotes();
                    }
                  }}
                  placeholder="Добавьте примечание по заказу… (Ctrl+Enter — сохранить)"
                  rows={3}
                />
              </div>

              <details className="order-pool-collapsible">
                <summary className="order-pool-collapsible__summary">
                  <span>История изменений</span>
                  <span className="order-pool-collapsible__count">{orderActivity.length}</span>
                </summary>
                <div className="order-activity-panel__timeline">
                  {activityLoading ? (
                    <div className="order-activity-panel__empty">Загрузка истории…</div>
                  ) : orderActivity.length === 0 ? (
                    <div className="order-activity-panel__empty">История пока пустая</div>
                  ) : (
                    orderActivity.map((event) => (
                      <div key={event.id} className="order-activity-event">
                        <div className="order-activity-event__top">
                          <span className="order-activity-event__title">{event.message}</span>
                          <span className="order-activity-event__date">{formatActivityDate(event.created_at)}</span>
                        </div>
                        <div className="order-activity-event__meta">{event.user_name || 'Система'}</div>
                        {event.comment && (
                          <div className="order-activity-event__comment">{event.comment}</div>
                        )}
                        {event.old_value != null && event.new_value != null && (
                          <div className="order-activity-event__change">
                            <span>{event.old_value}</span>
                            <span className="arrow">→</span>
                            <span>{event.new_value}</span>
                          </div>
                        )}
                      </div>
                    ))
                  )}
                </div>
              </details>
            </>
          ) : (
            <div className="pool-empty-dashboard">
              <div className="pool-empty-dashboard__intro">
                <h2>Выберите заказ слева</h2>
                <p>
                  Нажмите <kbd>/</kbd> для быстрого поиска или <kbd>↑</kbd><kbd>↓</kbd> для переключения по списку.
                </p>
              </div>
              <div className="pool-empty-kpis">
                <button
                  type="button"
                  className="pool-kpi pool-kpi--warm"
                  onClick={() => dispatchFilters({ type: 'setAssigned', value: 'not_assigned' })}
                >
                  <span className="pool-kpi__label">Свободные</span>
                  <strong className="pool-kpi__value">{poolSummary.open}</strong>
                </button>
                <button
                  type="button"
                  className="pool-kpi"
                  onClick={() => dispatchFilters({ type: 'setAssigned', value: 'mine' })}
                >
                  <span className="pool-kpi__label">Мои</span>
                  <strong className="pool-kpi__value">{poolSummary.mine}</strong>
                </button>
                <button
                  type="button"
                  className="pool-kpi"
                  onClick={() => dispatchFilters({ type: 'setQuickFilter', value: 'awaiting_payment' })}
                >
                  <span className="pool-kpi__label">Ждут BePaid</span>
                  <strong className="pool-kpi__value">{poolSummary.awaiting}</strong>
                </button>
                <button
                  type="button"
                  className="pool-kpi pool-kpi--danger"
                  onClick={() => dispatchFilters({ type: 'setQuickFilter', value: 'debt' })}
                >
                  <span className="pool-kpi__label">С долгом · {poolSummary.debtCount}</span>
                  <strong className="pool-kpi__value"><MoneyAmount value={poolSummary.debt} /></strong>
                </button>
              </div>
              {poolSummary.byPoint.length > 0 ? (
                <div className="pool-empty-points">
                  <div className="pool-passport__section">По точкам выдачи и доставке</div>
                  <div className="pool-empty-points__grid">
                    {poolSummary.byPoint.map((point) => (
                      <button
                        key={point.label}
                        type="button"
                        className={`pool-empty-point pool-sheet__point--${point.variant}`}
                        title="Открыть первый заказ"
                        onClick={() => setSelectedOrder(point.firstOrder)}
                      >
                        <span className="pool-empty-point__name">
                          <AppIcon name={point.variant === 'pickup' ? 'building' : 'package'} size="xs" />
                          <span>{point.label}</span>
                        </span>
                        <strong className="pool-empty-point__count">{point.count}</strong>
                      </button>
                    ))}
                  </div>
                </div>
              ) : null}
            </div>
          )}
        </div>
      </div>

      <footer className="order-pool-footer">
        <span>Показано {visibleOrders.length} из {orders.length} · фильтр {poolFilterLabel}</span>
        <span>
          Свободные: {poolSummary.open}
          {' · '}
          Мои: {poolSummary.mine}
          {' · '}
          BePaid: {poolSummary.awaiting}
          {' · '}
          долг по пулу: <MoneyAmount value={poolSummary.debt} />
        </span>
      </footer>

      {showFilesModal && selectedOrder && (
        <FilesModal
          isOpen={showFilesModal}
          onClose={() => setShowFilesModal(false)}
          orderId={selectedOrder.id}
          orderNumber={selectedOrder.number || ''}
          items={selectedOrder.items ?? []}
        />
      )}
      {showPrepaymentModal && selectedOrder && (
        <PrepaymentModal
          isOpen={showPrepaymentModal}
          onClose={() => setShowPrepaymentModal(false)}
          orderId={selectedOrder.id}
          orderNumber={selectedOrder.number || ''}
          currentAmount={selectedOrder.prepaymentAmount}
          currentPaymentMethod={selectedOrder.paymentMethod}
          currentPrepaymentStatus={selectedOrder.prepaymentStatus}
          currentEmail={selectedOrder.customerEmail || ''}
          totalOrderAmount={getOrderTotal(selectedOrder)}
          context="pool"
          invoiceSettlement={selectedOrder.payment_channel === 'invoice'}
          onPrepaymentCreated={handlePrepaymentCreated}
        />
      )}
      {showPrepaymentDetailsModal && selectedOrder && (
        <PrepaymentDetailsModal
          isOpen={showPrepaymentDetailsModal}
          onClose={() => setShowPrepaymentDetailsModal(false)}
          order={selectedOrder}
          onPrepaymentUpdate={() => {
            void refreshSingleOrder(selectedOrder.id, selectedOrder.notes || '');
          }}
          onOpenPrepaymentModal={() => setShowPrepaymentModal(true)}
        />
      )}
      {showSendPaymentLinkModal && selectedOrder && (
        <SendPaymentLinkModal
          isOpen={showSendPaymentLinkModal}
          onClose={() => setShowSendPaymentLinkModal(false)}
          order={selectedOrder}
          debtAmount={getOrderDebt(selectedOrder)}
          onUpdated={(updated) => {
            updateOrderInList(updated.id, updated);
            void refreshSingleOrder(updated.id, updated.notes || '');
          }}
          onToast={(type, title, message) => {
            if (type === 'success') toast.success(title, message);
            else toast.error(title, message);
          }}
        />
      )}
      {showCalculator && selectedOrder && lineAccess.kind === 'open' ? (
        <FeatureFlaggedCalculator
          isOpen
          onClose={() => setShowCalculator(false)}
          onAddToOrder={(item) => {
            void handleAddPoolItem(item);
          }}
          orderId={selectedOrder.id}
          orderItems={selectedOrder.items}
        />
      ) : null}
      {ReasonPromptModalElement}
    </div>
  );
};
