import React from 'react';
import { AppIcon } from '../ui/AppIcon';
import { BynSymbol } from '../ui/BynSymbol';
import { isSettledPrepaymentStatus } from '../../utils/numberInput';

export interface OrderAmountsDisplayProps {
  subtotal: number;
  discountAmount?: number;
  bonusSpent?: number;
  total: number;
  prepaymentAmount?: number;
  prepaymentStatus?: string;
  paymentMethod?: 'online' | 'offline' | 'telegram';
  taxRate?: number;
  /** С API; если не задан — total − prepayment */
  debt?: number;
  /** Скрыть блок предоплаты/долга (если показывается отдельно, напр. в пуле заказов) */
  showPaymentBreakdown?: boolean;
  /** Полоска под списком позиций: итог, предоплата и долг в один ряд */
  variant?: 'stack' | 'bar' | 'passport';
  discountPercent?: number;
  prepaymentUpdatedAt?: string | null;
}

const bynAmount = (n: number) =>
  new Intl.NumberFormat('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(n);
const BynValue: React.FC<{ children: number }> = ({ children }) => (
  <>
    {bynAmount(children)} <BynSymbol />
  </>
);

/** Блок итогов заказа — только отображение сумм с API. */
export const OrderTotal: React.FC<OrderAmountsDisplayProps> = ({
  subtotal,
  discountAmount = 0,
  bonusSpent = 0,
  total,
  prepaymentAmount = 0,
  prepaymentStatus,
  paymentMethod,
  taxRate = 0,
  debt: debtFromApi,
  showPaymentBreakdown = true,
  variant = 'stack',
  discountPercent = 0,
  prepaymentUpdatedAt,
}) => {
  const disc = discountAmount;
  const isMarkup = discountPercent < 0;
  const adjustment = Math.abs(disc);
  const rate = Number(taxRate) || 0;
  const tax = rate > 0 ? (subtotal - disc) * rate : 0;
  const prepayment = Number(prepaymentAmount) || 0;
  const debt =
    typeof debtFromApi === 'number' && Number.isFinite(debtFromApi)
      ? debtFromApi
      : Math.max(0, Math.round((total - prepayment) * 100) / 100);
  const isBank = String(prepaymentStatus ?? '').trim().toLowerCase() === 'bank';
  const isPaid = isSettledPrepaymentStatus(prepaymentStatus);

  if (variant === 'passport') {
    const paidNote = isPaid && prepayment > 0 ? 'оплачено' : '';
    const paidDate = prepaymentUpdatedAt
      ? new Date(prepaymentUpdatedAt).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' })
      : '';
    const prepayNote = [paidNote, paidDate && !Number.isNaN(new Date(prepaymentUpdatedAt || '').getTime()) ? paidDate : '']
      .filter(Boolean)
      .join(' · ');
    return (
      <div className="pc-passport">
        <div className="pc-passport__cell">
          <span className="pc-passport__label">Подытог</span>
          <span className="pc-passport__value"><BynValue>{subtotal}</BynValue></span>
        </div>
        <div className={`pc-passport__cell${bonusSpent > 0 ? ' pc-passport__cell--bonus' : ''}`}>
          <span className="pc-passport__label">
            {bonusSpent > 0 && disc === 0 && !isMarkup
              ? 'Скидка за бонусы'
              : isMarkup
                ? `Наценка ${Math.abs(discountPercent)}%`
                : discountPercent > 0
                  ? `Скидка ${discountPercent}%`
                  : 'Скидка'}
          </span>
          <span className="pc-passport__value">
            {bonusSpent > 0 && disc === 0 && !isMarkup ? (
              <>−<BynValue>{bonusSpent}</BynValue></>
            ) : (
              <BynValue>{isMarkup ? adjustment : disc}</BynValue>
            )}
          </span>
          {bonusSpent > 0 && (disc !== 0 || isMarkup) ? (
            <span className="pc-passport__note pc-passport__note--bonus">
              бонусы −<BynValue>{bonusSpent}</BynValue>
            </span>
          ) : null}
        </div>
        <div className="pc-passport__cell">
          <span className="pc-passport__label">Предоплата</span>
          <span className="pc-passport__value"><BynValue>{prepayment}</BynValue></span>
          {prepayNote ? <span className="pc-passport__note">{prepayNote}</span> : null}
        </div>
        <div className={`pc-passport__cell${debt > 0 ? ' pc-passport__cell--debt' : ''}`}>
          <span className="pc-passport__label">Долг</span>
          <span className="pc-passport__value"><BynValue>{debt}</BynValue></span>
        </div>
        <div className="pc-passport__cell pc-passport__cell--total">
          <span className="pc-passport__label">Итого</span>
          <span className="pc-passport__value"><BynValue>{total}</BynValue></span>
        </div>
      </div>
    );
  }

  if (variant === 'bar') {
    return (
      <div className="order-total order-total--bar">
        <div className="order-total-bar__cell">
          <span className="order-total-bar__label">Итого</span>
          <strong>
            <BynValue>{total}</BynValue>
          </strong>
          {disc > 0 ? (
            <span className="order-total-bar__note">
              скидка <BynValue>{disc}</BynValue>
            </span>
          ) : isMarkup ? (
            <span className="order-total-bar__note">
              наценка <BynValue>{adjustment}</BynValue>
            </span>
          ) : bonusSpent > 0 ? (
            <span className="order-total-bar__note">
              скидка за бонусы −<BynValue>{bonusSpent}</BynValue>
            </span>
          ) : null}
        </div>
        <div className="order-total-bar__cell order-total-bar__cell--center">
          <span className="order-total-bar__label">Предоплата</span>
          <strong className={isPaid && prepayment > 0 ? 'is-paid' : undefined}>
            <BynValue>{prepayment}</BynValue>
          </strong>
        </div>
        <div className={`order-total-bar__cell order-total-bar__cell--end${debt > 0 ? ' is-debt' : ' is-paid'}`}>
          <span className="order-total-bar__label">Долг</span>
          <strong>
            <BynValue>{debt}</BynValue>
          </strong>
        </div>
      </div>
    );
  }

  return (
    <div className="order-total">
      <div className="order-total__line">
        <span>Подытог:</span>
        <span>
          <BynValue>{subtotal}</BynValue>
        </span>
      </div>
      {disc > 0 && (
        <div className="order-total__line">
          <span>Скидка:</span>
          <span>
            -<BynValue>{disc}</BynValue>
          </span>
        </div>
      )}
      {isMarkup && (
        <div className="order-total__line">
          <span>Наценка:</span>
          <span>
            +<BynValue>{adjustment}</BynValue>
          </span>
        </div>
      )}
      {bonusSpent > 0 && (
        <div className="order-total__line">
          <span>Скидка за бонусы:</span>
          <span>
            −<BynValue>{bonusSpent}</BynValue>
          </span>
        </div>
      )}
      {tax > 0 && (
        <div className="order-total__line">
          <span>НДС:</span>
          <span>
            <BynValue>{tax}</BynValue>
          </span>
        </div>
      )}
      <hr />
      <div className="order-total__sum">
        <span>Итого:</span>
        <span>
          <BynValue>{total}</BynValue>
        </span>
      </div>

      {showPaymentBreakdown && prepayment > 0 && (
        <>
          <hr />
          <div className="order-total__line prepayment">
            <span className="order-total__prepayment-label">
              <AppIcon name="card" size="xs" />
              Предоплата (
              {isBank ? (
                <>
                  <AppIcon name="building" size="xs" /> По счёту
                </>
              ) : paymentMethod === 'online' ? (
                <>
                  <AppIcon name="wallet" size="xs" /> Онлайн
                </>
              ) : (
                <>
                  <AppIcon name="building" size="xs" /> Оффлайн
                </>
              )}
              ):
            </span>
            <span className={`order-total__prepayment-value ${isPaid ? 'paid' : 'pending'}`}>
              {isPaid ? <AppIcon name="check" size="xs" /> : <AppIcon name="clock" size="xs" />}
              <BynValue>{prepayment}</BynValue>
            </span>
          </div>
          <div className="order-total__line debt">
            <span>Долг клиента:</span>
            <span className={debt >0 ? 'debt-amount' : 'paid-amount'}>
              {debt > 0 ? (
                <BynValue>{debt}</BynValue>
              ) : (
                <>
                  <AppIcon name="check" size="xs" /> Оплачено полностью
                </>
              )}
            </span>
          </div>
        </>
      )}
    </div>
  );
};
