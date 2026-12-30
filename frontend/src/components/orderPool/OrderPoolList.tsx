import React from 'react';
import { Order } from '../../types';
import { AppIcon, MoneyAmount } from '../ui';
import { getPoolPaymentInfo } from '../../utils/poolPaymentStatus';
import {
  formatWorkDayLabel,
  getEffectiveResponsibleUserId,
  getOrderReadyLabel,
  getPoolFulfillmentChip,
  getSourceStamp,
  groupOrdersByWorkDay,
  shortPickupPointName,
} from './orderPoolUtils';
import { isPoolOrderStatusId, type OrderStatus } from '../../hooks/useOrderStatuses';
import { OrderStamp } from '../order/OrderStamp';
import { PoolLoader } from './PoolLoader';

function clockLabel(value?: string | null): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
}

function orderCountLabel(count: number): string {
  const n10 = count % 10;
  const n100 = count % 100;
  if (n10 === 1 && n100 !== 11) return 'заказ';
  if (n10 >= 2 && n10 <= 4 && (n100 < 12 || n100 > 14)) return 'заказа';
  return 'заказов';
}

const OrderRow = React.memo<{
  order: Order;
  isSelected: boolean;
  onSelect: (order: Order) => void;
  onTakeOrder?: (order: Order) => void;
  currentUserId: number;
  statuses: OrderStatus[];
  statusesMap: Map<number, OrderStatus>;
  usersMap: Map<number, string>;
  getOrderDebt: (order: Order) => number;
  getOrderTotal: (order: Order) => number;
  onCopyPhone?: (phone: string) => void;
}>(({
  order,
  isSelected,
  onSelect,
  onTakeOrder,
  currentUserId,
  statuses,
  statusesMap,
  usersMap,
  getOrderDebt,
  getOrderTotal,
  onCopyPhone,
}) => {
  const statusId = Number(order.status);
  const statusInfo = statusesMap.get(statusId);
  const payment = getPoolPaymentInfo(order);
  const total = getOrderTotal(order);
  const debt = getOrderDebt(order);
  const responsibleId = getEffectiveResponsibleUserId(order);
  const isAssigned = responsibleId != null;
  const isCancelled = order.is_cancelled === 1;
  const canTake = !isCancelled && !isAssigned && isPoolOrderStatusId(statusId);
  const createdAt = order.created_at ?? (order as { createdAt?: string }).createdAt;
  const responsibleName = responsibleId == null
    ? '—'
    : usersMap.get(responsibleId) || 'назначен';
  const readiness = getOrderReadyLabel(order);
  const readyText = [
    readiness.readyAtLabel !== '—' ? readiness.readyAtLabel : '',
    readiness.label,
  ].filter(Boolean).join(' · ');
  const isCompleted =
    statusInfo?.code === 'completed' ||
    statusInfo?.name === 'Завершён' ||
    statusId === 7;
  const isUrgent = !isCancelled && !isCompleted && readiness.isHourSla;
  const isOpen = !isCancelled && !isCompleted && !isAssigned;
  const bonusSpent = Number(order.bonusSpent ?? order.bonus_spent ?? 0);

  const chip = getPoolFulfillmentChip(order);
  const fallbackPoint = !chip && order.fulfillment_department_name
    ? shortPickupPointName(order.fulfillment_department_name, order.fulfillment_department_code)
      ?? order.fulfillment_department_name
    : null;

  return (
    <tr
      data-order-id={order.id}
      className={[
        'pool-sheet__row',
        isSelected ? 'is-selected' : '',
        isCancelled ? 'is-cancelled' : '',
        isCompleted ? 'is-completed' : '',
        isUrgent ? 'is-urgent' : '',
        isOpen ? 'is-open' : '',
        responsibleId === currentUserId ? 'is-mine' : '',
      ].filter(Boolean).join(' ')}
      onClick={() => onSelect(order)}
      onKeyDown={(event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onSelect(order);
        }
      }}
      tabIndex={0}
      aria-selected={isSelected}
    >
      <td className="pool-sheet__cell-order">
        <div className="pool-sheet__number">{order.number}</div>
        <div className="pool-sheet__meta">
          {order.source ? <span>{getSourceStamp(order.source)}</span> : null}
          <time dateTime={createdAt}>{clockLabel(createdAt)}</time>
        </div>
        {chip ? (
          <div
            className={`pool-sheet__point pool-sheet__point--${chip.variant}`}
            title={chip.title}
          >
            <AppIcon name={chip.variant === 'pickup' ? 'building' : 'package'} size="xs" />
            <span className="pool-sheet__point-text">{chip.pointName}</span>
          </div>
        ) : fallbackPoint ? (
          <div className="pool-sheet__point pool-sheet__point--pickup" title={order.fulfillment_department_name || undefined}>
            <AppIcon name="building" size="xs" />
            <span className="pool-sheet__point-text">{fallbackPoint}</span>
          </div>
        ) : null}
      </td>
      <td className="pool-sheet__cell-client">
        <div className="pool-sheet__client" title={order.customerName || undefined}>
          {order.customerName || 'Клиент не указан'}
        </div>
        {order.customerPhone ? (
          <button
            type="button"
            className="pool-sheet__phone"
            title="Скопировать телефон"
            onClick={(event) => {
              event.stopPropagation();
              onCopyPhone?.(order.customerPhone!);
            }}
          >
            {order.customerPhone}
          </button>
        ) : (
          <div className="pool-sheet__meta">—</div>
        )}
        {(() => {
          const customerNotes = (order.customer?.notes || '').trim();
          const personalDiscount =
            Number(order.customer?.discount_percent ?? 0) ||
            (order.discount_source === 'customer_personal' ? Number(order.discount_percent ?? 0) : 0);
          if (!customerNotes && personalDiscount <= 0) return null;
          return (
            <div className="pool-sheet__client-badges">
              {customerNotes ? (
                <span className="pool-sheet__note-badge" title={customerNotes}>
                  Заметка
                </span>
              ) : null}
              {personalDiscount > 0 ? (
                <span
                  className="pool-sheet__discount-badge"
                  title={`Персональная скидка клиента ${personalDiscount}%`}
                >
                  −{personalDiscount}%
                </span>
              ) : null}
            </div>
          );
        })()}
      </td>
      <td className="pool-sheet__cell-status">
        <div className="pool-sheet__ready">
          <OrderStamp
            status={statusInfo ?? { id: statusId, name: '' }}
            statuses={statuses}
            onlineCancelled={isCancelled}
          />
          {readyText ? (
            <div
              className={['pool-sheet__ready-when', readiness.isHourSla ? 'is-hour-sla' : '']
                .filter(Boolean)
                .join(' ')}
              title={readyText}
            >
              {readyText}
            </div>
          ) : null}
          {payment.tone === 'pending' ? (
            <div className="pool-sheet__pay">{payment.badge}</div>
          ) : null}
        </div>
      </td>
      <td className="pool-sheet__cell-money">
        <div className="pool-sheet__total"><MoneyAmount value={total} /></div>
        {debt > 0 ? (
          <div className="pool-sheet__due">
            долг <MoneyAmount value={debt} />
          </div>
        ) : total > 0 && !isCancelled ? (
          <div className="pool-sheet__paid">оплачено</div>
        ) : null}
        {bonusSpent > 0 ? (
          <div className="pool-sheet__bonus" title="Скидка за счёт клиентских бонусов">
            бонусы −<MoneyAmount value={bonusSpent} />
          </div>
        ) : null}
      </td>
      <td className="pool-sheet__cell-owner">
        {canTake && onTakeOrder ? (
          <button
            type="button"
            className="pool-sheet__take"
            title="Назначить себя ответственным"
            onClick={(event) => {
              event.stopPropagation();
              onTakeOrder(order);
            }}
          >
            Взять
          </button>
        ) : isCancelled ? (
          <span className="pool-sheet__meta">—</span>
        ) : isAssigned ? (
          <div className="pool-sheet__who" title={responsibleName}>
            <span className="pool-sheet__who-name">{responsibleName}</span>
            {responsibleId === currentUserId ? <span className="pool-sheet__mine">мой</span> : null}
          </div>
        ) : (
          <span className="pool-sheet__pool">в пуле</span>
        )}
      </td>
    </tr>
  );
});

OrderRow.displayName = 'OrderPoolRow';

interface OrderPoolListProps {
  orders: Order[];
  selectedOrderId: number | null | undefined;
  currentUserId: number;
  statuses: OrderStatus[];
  statusesMap: Map<number, OrderStatus>;
  usersMap: Map<number, string>;
  onSelect: (order: Order) => void;
  onTakeOrder?: (order: Order) => void;
  onCopyPhone?: (phone: string) => void;
  searchLoading: boolean;
  emptyMessage?: string;
  emptyHint?: string;
  getOrderDebt: (order: Order) => number;
  getOrderTotal: (order: Order) => number;
}

export const OrderPoolList: React.FC<OrderPoolListProps> = ({
  orders,
  selectedOrderId,
  currentUserId,
  statuses,
  statusesMap,
  usersMap,
  onSelect,
  onTakeOrder,
  onCopyPhone,
  searchLoading,
  emptyMessage = 'Нет заказов по текущим фильтрам',
  emptyHint = 'Смените фильтры или сбросьте поиск',
  getOrderDebt,
  getOrderTotal,
}) => {
  const groups = React.useMemo(() => groupOrdersByWorkDay(orders), [orders]);

  if (orders.length === 0) {
    return (
      <div className="order-list-empty">
        <p className="order-list-empty__title">{emptyMessage}</p>
        <p className="order-list-empty__hint">{emptyHint}</p>
      </div>
    );
  }

  return (
    <div className={`order-list pool-sheet-wrap ${searchLoading ? 'order-list--searching' : ''}`}>
      {searchLoading && <PoolLoader label="Обновляем список" compact />}
      <table className="pool-sheet">
        <colgroup>
          <col className="pool-sheet__col-order" />
          <col className="pool-sheet__col-client" />
          <col className="pool-sheet__col-status" />
          <col className="pool-sheet__col-money" />
          <col className="pool-sheet__col-owner" />
        </colgroup>
        <thead>
          <tr>
            <th>Заказ / Точка</th>
            <th>Клиент</th>
            <th>Статус / Срок</th>
            <th className="is-right">Сумма / Долг</th>
            <th className="is-right">Ответств.</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((group) => {
            const dayTotal = group.orders.reduce((sum, order) => sum + getOrderTotal(order), 0);
            return (
              <React.Fragment key={group.key || 'none'}>
                <tr className="pool-sheet__day">
                  <td colSpan={5}>
                    <span>{formatWorkDayLabel(group.key)}</span>
                    <span className="pool-sheet__day-count">
                      {' '}{group.orders.length} {orderCountLabel(group.orders.length)} на <MoneyAmount value={dayTotal} />
                    </span>
                  </td>
                </tr>
                {group.orders.map((order) => (
                  <OrderRow
                    key={order.id}
                    order={order}
                    isSelected={selectedOrderId === order.id}
                    currentUserId={currentUserId}
                    statuses={statuses}
                    statusesMap={statusesMap}
                    usersMap={usersMap}
                    onSelect={onSelect}
                    onTakeOrder={onTakeOrder}
                    onCopyPhone={onCopyPhone}
                    getOrderDebt={getOrderDebt}
                    getOrderTotal={getOrderTotal}
                  />
                ))}
              </React.Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
};
