import React from 'react';
import { Order } from '../../types';
import { MoneyAmount } from '../ui';
import { getPoolPaymentInfo } from '../../utils/poolPaymentStatus';

interface OrderPoolPaymentSummaryProps {
  order: Order;
  prepay: number;
  debt: number;
  onCopyPaymentUrl: () => void;
  /** Только ссылка BePaid, без плашки оплаты. */
  linkOnly?: boolean;
}

export const OrderPoolPaymentSummary: React.FC<OrderPoolPaymentSummaryProps> = ({
  order,
  prepay,
  debt,
  onCopyPaymentUrl,
  linkOnly = false,
}) => {
  const payment = getPoolPaymentInfo(order);

  if (linkOnly) {
    if (!order.paymentUrl) return null;
    return (
      <div className="order-detail-payment__url pool-passport__paylink">
        <a href={order.paymentUrl} target="_blank" rel="noreferrer">
          BePaid
        </a>
        <button
          type="button"
          className="lg-btn order-detail-payment__copy"
          onClick={onCopyPaymentUrl}
        >
          Копировать ссылку
        </button>
      </div>
    );
  }

  return (
    <div className="order-detail-payment">
      <div className="order-detail-payment__chips">
        <div className="order-detail-payment__chip">
          <span className="order-detail-payment__label">Оплата</span>
          <span className={`order-detail-payment__badge order-detail-payment__badge--${payment.tone}`}>
            {payment.badge}
          </span>
        </div>
        <div className="order-detail-payment__chip">
          <span className="order-detail-payment__label">Предоплата</span>
          <span className="order-detail-payment__value">
            <MoneyAmount value={prepay} />
            <small>{payment.prepayLabel}</small>
          </span>
        </div>
        <div className="order-detail-payment__chip">
          <span className="order-detail-payment__label">Долг</span>
          <span className={`order-detail-payment__debt ${debt > 0 ? 'is-due' : 'is-paid'}`}>
            <MoneyAmount value={debt} />
          </span>
        </div>
        {Number(order.bonusSpent ?? order.bonus_spent ?? 0) > 0 && (
          <div className="order-detail-payment__chip order-detail-payment__chip--bonus">
            <span className="order-detail-payment__label">Скидка за бонусы</span>
            <span className="order-detail-payment__bonus">
              −<MoneyAmount value={Number(order.bonusSpent ?? order.bonus_spent ?? 0)} />
            </span>
          </div>
        )}
      </div>
      {order.paymentUrl && (
        <div className="order-detail-payment__url">
          <a href={order.paymentUrl} target="_blank" rel="noreferrer">
            BePaid
          </a>
          <button
            type="button"
            className="lg-btn order-detail-payment__copy"
            onClick={onCopyPaymentUrl}
          >
            Копировать
          </button>
        </div>
      )}
    </div>
  );
};
