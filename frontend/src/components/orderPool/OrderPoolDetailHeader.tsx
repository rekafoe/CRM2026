import React, { useEffect, useRef, useState } from 'react';
import { Order } from '../../types';
import { AssignableUserSelect } from '../orders/AssignableUserSelect';
import { OrderTransferModal } from '../orders/OrderTransferModal';
import { updateCustomer, type AssignableUser, type Department } from '../../api';
import {
  formatPoolStampDate,
  getEffectiveResponsibleUserId,
  getOrderReadyLabel,
  getPoolFulfillmentChip,
  getSourceStamp,
  poolFulfillmentShowsBanner,
  shortPickupPointName,
} from './orderPoolUtils';
import { OrderPoolFulfillmentBanner } from './OrderPoolFulfillmentBanner';
import { isPoolOrderStatusId } from '../../hooks/useOrderStatuses';
import { OrderDeliveryBlock } from '../orders/OrderDeliveryBlock';
import { OrderPoolPaymentSummary } from './OrderPoolPaymentSummary';
import { getPoolPaymentInfo } from '../../utils/poolPaymentStatus';
import { OrderStamp } from '../order/OrderStamp';
import { AppIcon } from '../ui/AppIcon';

interface OrderPoolDetailHeaderProps {
  order: Order;
  currentUserId: number;
  prepay: number;
  debt: number;
  detailLoading?: boolean;
  onCopyPaymentUrl: () => void;
  allUsers: Array<{ id: number; name: string }>;
  assignableOnShift?: AssignableUser[];
  assignableAll?: AssignableUser[];
  departments?: Department[];
  assignableDate?: string;
  onResponsibleChange: (userId: number | null) => void;
  onTransferred?: (order: Order) => void;
  onTransferError?: (message: string) => void;
  onAssignToMe: () => void;
  onShowFiles: () => void;
  onShowPrepayment: () => void;
  onSendPaymentLink: () => void;
  onRemovePrepayment: () => void;
  onIssueOrder: () => void;
  onCancelOrder: () => void;
  onPermanentDelete: () => void;
  onCopyPhone?: (phone: string) => void;
  onCustomerNoteSaved?: (customerId: number, notes: string) => void;
  onCustomerNoteError?: (message: string) => void;
  showRemovePrepayment: boolean;
  showIssueOrder: boolean;
  showCancelOrder: boolean;
  showPermanentDelete: boolean;
  issuing: boolean;
  statusLabel?: string;
  children?: React.ReactNode;
}

function channelTag(channel?: string | null): string {
  switch (channel) {
    case 'invoice':
      return 'Счёт';
    case 'internal':
      return 'Внутренние';
    case 'not_cashed':
      return '';
    default:
      return 'Касса';
  }
}

function invoiceLine(channel?: string | null): string {
  return channel === 'invoice' ? 'по счёту' : 'не выставлен';
}

export const OrderPoolDetailHeader: React.FC<OrderPoolDetailHeaderProps> = ({
  order,
  prepay,
  debt,
  detailLoading = false,
  onCopyPaymentUrl,
  allUsers,
  assignableOnShift = [],
  assignableAll = [],
  departments = [],
  assignableDate,
  onResponsibleChange,
  onTransferred,
  onTransferError,
  onAssignToMe,
  onShowFiles,
  onShowPrepayment,
  onSendPaymentLink,
  onRemovePrepayment,
  onIssueOrder,
  onCancelOrder,
  onPermanentDelete,
  onCopyPhone,
  onCustomerNoteSaved,
  onCustomerNoteError,
  showRemovePrepayment,
  showIssueOrder,
  showCancelOrder,
  showPermanentDelete,
  issuing,
  statusLabel,
  children,
}) => {
  const [transferOpen, setTransferOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [editingCustomerNote, setEditingCustomerNote] = useState(false);
  const [customerNoteDraft, setCustomerNoteDraft] = useState('');
  const [savingCustomerNote, setSavingCustomerNote] = useState(false);
  const moreRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setMoreOpen(false);
    setEditingCustomerNote(false);
    setCustomerNoteDraft('');
  }, [order.id]);

  useEffect(() => {
    if (!moreOpen) return;
    const handleOutside = (event: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(event.target as Node)) {
        setMoreOpen(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMoreOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    document.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      document.removeEventListener('keydown', handleEsc);
    };
  }, [moreOpen]);

  const responsibleId = getEffectiveResponsibleUserId(order);
  const canReassign = isPoolOrderStatusId(Number(order.status));
  const showCancelled = order.is_cancelled === 1;
  const readiness = getOrderReadyLabel(order);
  const needsAssign = canReassign && responsibleId == null;
  const createdAt = order.created_at ?? (order as { createdAt?: string }).createdAt;
  const createdLabel = formatPoolStampDate(createdAt);
  const roleOnShift = assignableOnShift.length > 0 ? assignableOnShift : allUsers;
  const roleAll = assignableAll.length > 0 ? assignableAll : allUsers;
  const payment = getPoolPaymentInfo(order);
  const fulfillmentChip = getPoolFulfillmentChip(order);
  const fallbackPointName = !fulfillmentChip && order.fulfillment_department_name
    ? shortPickupPointName(order.fulfillment_department_name, order.fulfillment_department_code)
      ?? order.fulfillment_department_name
    : null;
  const showFulfillmentBanner = poolFulfillmentShowsBanner(fulfillmentChip);
  const showDeliveryDetails = Boolean(order.delivery);
  const showFulfillmentPoint = !showDeliveryDetails && Boolean(order.fulfillment_department_name);
  const sourceStamp = order.source ? getSourceStamp(order.source) : '';
  const channel = channelTag(order.payment_channel);
  const customer = order.customer;
  const isLegal = customer?.type === 'legal';
  const legalName = customer?.legal_name || customer?.company_name || '';
  const taxId = customer?.tax_id || '';
  const contactName = customer?.authorized_person || '';
  const customerNotes = (customer?.notes || '').trim();
  const customerDiscount = Number(customer?.discount_percent ?? 0);
  const orderDiscount = Number(order.discount_percent ?? 0);
  const bonusSpent = Number(order.bonusSpent ?? order.bonus_spent ?? 0);
  const hasCustomerId = order.customer_id != null && Number(order.customer_id) > 0;
  const skippedPersonalReason =
    customerDiscount > 0 &&
    orderDiscount === 0 &&
    order.discount_source !== 'auto_legal' &&
    order.is_cancelled !== 1
      ? bonusSpent > 0
        ? 'списаны бонусы'
        : payment.isOnline
          ? 'онлайн-оплата'
          : prepay > 0
            ? 'внесена предоплата'
            : order.discount_locked
              ? 'скидка зафиксирована'
              : 'скидка не применена или сброшена'
      : null;

  const handleSaveCustomerNote = async () => {
    if (!hasCustomerId || savingCustomerNote) return;
    const targetCustomerId = Number(order.customer_id);
    const trimmed = customerNoteDraft.trim();
    try {
      setSavingCustomerNote(true);
      await updateCustomer(targetCustomerId, { notes: trimmed });
      setEditingCustomerNote(false);
      onCustomerNoteSaved?.(targetCustomerId, trimmed);
    } catch (err: unknown) {
      const message =
        err instanceof Error ? err.message : 'Не удалось сохранить заметку по клиенту';
      onCustomerNoteError?.(message);
    } finally {
      setSavingCustomerNote(false);
    }
  };

  return (
    <div className="order-pool-detail-header">
      <div className="pool-detail-sticky">
        <div className="pool-passport__eyebrow">
          <span>Выбран</span>
          {sourceStamp ? <span>{sourceStamp}</span> : null}
          {createdLabel ? <span>{createdLabel}</span> : null}
          {detailLoading ? <span className="pool-detail-sticky__syncing">обновляем…</span> : null}
        </div>
        <div className="pool-passport__title">
          <h2 className="order-pool-detail-header__number">{order.number}</h2>
          <OrderStamp
            status={statusLabel ? { id: Number(order.status), name: statusLabel } : { id: Number(order.status), name: '' }}
            onlineCancelled={showCancelled}
          />
          {fulfillmentChip ? (
            <span
              className={`pool-detail-sticky__point pool-sheet__point--${fulfillmentChip.variant}`}
              title={fulfillmentChip.title}
            >
              <AppIcon name={fulfillmentChip.variant === 'pickup' ? 'building' : 'package'} size="xs" />
              <span>{fulfillmentChip.pointName}</span>
            </span>
          ) : fallbackPointName ? (
            <span
              className="pool-detail-sticky__point pool-sheet__point--pickup"
              title={order.fulfillment_department_name || undefined}
            >
              <AppIcon name="building" size="xs" />
              <span>{fallbackPointName}</span>
            </span>
          ) : null}
        </div>

        <div className="pool-detail-sticky__actions" role="toolbar" aria-label="Действия по заказу">
          {needsAssign ? (
            <button
              type="button"
              className="lg-btn lg-btn--primary"
              onClick={onAssignToMe}
            >
              <AppIcon name="user" size="xs" />
              Взять себе
            </button>
          ) : null}
          <button type="button" className="lg-btn lg-btn--soft" onClick={onShowFiles}>
            <AppIcon name="folder" size="xs" />
            Файлы
          </button>
          <button
            type="button"
            className="lg-btn lg-btn--soft"
            onClick={onShowPrepayment}
            title="Внести предоплату"
          >
            <AppIcon name="card" size="xs" />
            Предоплата
          </button>
          {showIssueOrder ? (
            <button
              type="button"
              className="lg-btn lg-btn--success"
              onClick={onIssueOrder}
              disabled={issuing}
            >
              {issuing ? 'Выдача…' : 'Выдать'}
            </button>
          ) : null}
          <button
            type="button"
            className="lg-btn lg-btn--attention pool-passport__transfer"
            onClick={() => setTransferOpen(true)}
            title={
              fulfillmentChip?.variant === 'pickup'
                ? `Передать заказ на точку «${fulfillmentChip.pointName}»`
                : 'Передать коллеге или в другой павильон'
            }
          >
            {fulfillmentChip?.variant === 'pickup'
              ? `Передать на ${fulfillmentChip.pointName}`
              : 'Передать'}
          </button>
          <div className="pool-more-menu" ref={moreRef}>
            <button
              type="button"
              className="lg-btn lg-btn--quiet"
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen((open) => !open)}
            >
              Ещё ▾
            </button>
            {moreOpen ? (
              <div className="pool-more-menu__popover" role="menu">
                <button
                  type="button"
                  role="menuitem"
                  className="pool-more-menu__item"
                  onClick={() => {
                    setMoreOpen(false);
                    onSendPaymentLink();
                  }}
                >
                  <AppIcon name="link" size="xs" />
                  Ссылка на оплату
                </button>
                {showRemovePrepayment ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pool-more-menu__item pool-more-menu__item--danger"
                    onClick={() => {
                      setMoreOpen(false);
                      onRemovePrepayment();
                    }}
                  >
                    Снять предоплату
                  </button>
                ) : null}
                {showCancelOrder ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pool-more-menu__item pool-more-menu__item--danger"
                    onClick={() => {
                      setMoreOpen(false);
                      onCancelOrder();
                    }}
                  >
                    <AppIcon name="x" size="xs" />
                    Отменить заказ
                  </button>
                ) : null}
                {showPermanentDelete ? (
                  <button
                    type="button"
                    role="menuitem"
                    className="pool-more-menu__item pool-more-menu__item--danger"
                    onClick={() => {
                      setMoreOpen(false);
                      onPermanentDelete();
                    }}
                  >
                    <AppIcon name="trash" size="xs" />
                    Удалить из базы
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <div className="pool-passport__identity">
        <div className="pool-passport__tags">
          {needsAssign ? <span className="pc-order-tag pc-order-tag--open">Без ответственного</span> : null}
          {channel ? <span className="pc-order-tag">{channel}</span> : null}
          {payment.tone !== 'none' ? <span className="pc-order-tag">{payment.badge}</span> : null}
          {order.discount_source === 'customer_personal' && orderDiscount > 0 ? (
            <span
              className="pc-order-tag pc-order-tag--discount"
              title="Закреплена в карточке клиента и применена автоматически"
            >
              Скидка клиента −{orderDiscount}%
            </span>
          ) : null}
        </div>

        {(showFulfillmentBanner || showDeliveryDetails || showFulfillmentPoint) ? (
          <div className="order-pool-fulfillment-row">
            <OrderPoolFulfillmentBanner
              chip={fulfillmentChip}
              size="detail"
              showHint={!showDeliveryDetails}
            />
            {showDeliveryDetails && order.delivery ? (
              <OrderDeliveryBlock delivery={order.delivery} />
            ) : null}
            {showFulfillmentPoint ? (
              <div className="order-pool-fulfillment__point">
                Точка выдачи: <strong>{shortPickupPointName(order.fulfillment_department_name, order.fulfillment_department_code) ?? order.fulfillment_department_name}</strong>
                {order.fulfillment_department_code
                  ? ` (${order.fulfillment_department_code})`
                  : ''}
              </div>
            ) : null}
          </div>
        ) : null}

        <div className="pool-passport__section">Клиент</div>
        <div className="pc-spec-list">
          {isLegal ? (
            <>
              <div className="pc-spec-row">
                <span className="pc-spec-row__label">Юрлицо</span>
                <span className="pc-spec-row__leader" />
                <span className="pc-spec-row__value">{legalName || order.customerName || 'Не указан'}</span>
              </div>
              <div className="pc-spec-row">
                <span className="pc-spec-row__label">УНП</span>
                <span className="pc-spec-row__leader" />
                <span className="pc-spec-row__value">{taxId || '—'}</span>
              </div>
            </>
          ) : (
            <div className="pc-spec-row">
              <span className="pc-spec-row__label">Клиент</span>
              <span className="pc-spec-row__leader" />
              <span className="pc-spec-row__value">{order.customerName || 'Не указан'}</span>
            </div>
          )}
          <div className="pc-spec-row">
            <span className="pc-spec-row__label">Телефон</span>
            <span className="pc-spec-row__leader" />
            {order.customerPhone ? (
              <button
                type="button"
                className="order-pool-detail-header__phone-btn pc-spec-row__value"
                title="Скопировать телефон"
                onClick={() => onCopyPhone?.(order.customerPhone!)}
              >
                {order.customerPhone}
              </button>
            ) : (
              <span className="pc-spec-row__value">—</span>
            )}
          </div>
          {contactName ? (
            <div className="pc-spec-row">
              <span className="pc-spec-row__label">Контакт</span>
              <span className="pc-spec-row__leader" />
              <span className="pc-spec-row__value">{contactName}</span>
            </div>
          ) : null}
          <div className="pc-spec-row">
            <span className="pc-spec-row__label">Готовность</span>
            <span className="pc-spec-row__leader" />
            <span className="pc-spec-row__value">
              {readiness.readyAtLabel}
              {readiness.label ? (
                <span className={['order-pool-detail-header__ready-hint', readiness.isHourSla ? 'is-hour-sla' : ''].filter(Boolean).join(' ')}>
                  {' '}· {readiness.label}
                </span>
              ) : null}
            </span>
          </div>
          <div className="pc-spec-row">
            <span className="pc-spec-row__label">Счёт</span>
            <span className="pc-spec-row__leader" />
            <span className="pc-spec-row__value">{invoiceLine(order.payment_channel)}</span>
          </div>
        </div>

        {hasCustomerId ? (
          editingCustomerNote ? (
            <div className="pool-customer-note pool-customer-note--editing">
              <div className="pool-customer-note__head">
                <span className="pool-customer-note__title">Заметка по клиенту</span>
              </div>
              <textarea
                className="pool-customer-note__textarea"
                rows={2}
                value={customerNoteDraft}
                onChange={(e) => setCustomerNoteDraft(e.target.value)}
                placeholder="Особенности клиента, важные договорённости..."
                disabled={savingCustomerNote}
              />
              <div className="pool-customer-note__actions">
                <button
                  type="button"
                  className="lg-btn lg-btn--primary"
                  disabled={savingCustomerNote}
                  onClick={() => void handleSaveCustomerNote()}
                >
                  {savingCustomerNote ? 'Сохраняем…' : 'Сохранить'}
                </button>
                <button
                  type="button"
                  className="lg-btn lg-btn--quiet"
                  disabled={savingCustomerNote}
                  onClick={() => setEditingCustomerNote(false)}
                >
                  Отмена
                </button>
              </div>
            </div>
          ) : customerNotes ? (
            <div className="pool-customer-note">
              <div className="pool-customer-note__head">
                <span className="pool-customer-note__title">Заметка по клиенту</span>
                <button
                  type="button"
                  className="pool-customer-note__edit-btn"
                  onClick={() => {
                    setCustomerNoteDraft(customerNotes);
                    setEditingCustomerNote(true);
                  }}
                >
                  Изменить
                </button>
              </div>
              <div className="pool-customer-note__text">{customerNotes}</div>
            </div>
          ) : (
            <button
              type="button"
              className="pool-customer-note__add"
              onClick={() => {
                setCustomerNoteDraft('');
                setEditingCustomerNote(true);
              }}
            >
              + Заметка по клиенту
            </button>
          )
        ) : null}

        {skippedPersonalReason ? (
          <div className="pool-customer-discount-notice">
            У клиента закреплена скидка {customerDiscount}% — не применена автоматически ({skippedPersonalReason}).
          </div>
        ) : null}

        <div className="order-detail-responsible">
          <label htmlFor="order-pool-responsible">
            Ответственный
            <AssignableUserSelect
              id="order-pool-responsible"
              value={responsibleId}
              onChange={(uid) => {
                if (uid == null) {
                  if (responsibleId != null) onResponsibleChange(null);
                  return;
                }
                if (uid === responsibleId) return;
                onResponsibleChange(uid);
              }}
              onShift={roleOnShift}
              all={roleAll}
              emptyLabel="— Не назначен"
              disabled={!canReassign}
              title={
                !canReassign
                  ? 'Переназначить можно только при статусе «Ожидает» или «Оформлен»'
                  : undefined
              }
            />
          </label>
        </div>
      </div>

      {children}

      <OrderPoolPaymentSummary
        order={order}
        prepay={prepay}
        debt={debt}
        onCopyPaymentUrl={onCopyPaymentUrl}
        linkOnly
      />

      <OrderTransferModal
        isOpen={transferOpen}
        onClose={() => setTransferOpen(false)}
        order={order}
        departments={departments}
        date={assignableDate}
        onTransferred={(updated) => onTransferred?.(updated)}
        onError={onTransferError}
      />
    </div>
  );
};
