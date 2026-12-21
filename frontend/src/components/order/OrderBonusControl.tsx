import React, { useCallback, useEffect, useState } from 'react';
import {
  getCustomerBonuses,
  refundOrderBonuses,
  spendOrderBonuses,
  type CustomerBonusAccount,
} from '../../api';
import { getApiErrorMessage } from '../../utils/downloadBlob';
import './OrderBonusControl.css';

interface OrderBonusControlProps {
  orderId: number;
  customerId?: number | null;
  subtotal: number;
  discountPercent?: number;
  bonusSpent?: number;
  paymentChannel?: string | null;
  isCancelled?: boolean;
  isCompleted?: boolean;
  onUpdated: () => void;
  onError?: (message: string) => void;
  onSuccess?: (message: string) => void;
}

function fmtByn(value: number): string {
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

export const OrderBonusControl: React.FC<OrderBonusControlProps> = ({
  orderId,
  customerId,
  subtotal,
  discountPercent = 0,
  bonusSpent = 0,
  paymentChannel,
  isCancelled = false,
  isCompleted = false,
  onUpdated,
  onError,
  onSuccess,
}) => {
  const [account, setAccount] = useState<CustomerBonusAccount | null>(null);
  const [amountInput, setAmountInput] = useState('');
  const [busy, setBusy] = useState(false);

  const canQueryAccount =
    Boolean(customerId && customerId > 0) &&
    paymentChannel !== 'invoice' &&
    paymentChannel !== 'internal' &&
    !isCancelled &&
    !isCompleted &&
    bonusSpent <= 0;

  const loadAccount = useCallback(async () => {
    if (!canQueryAccount || !customerId) {
      setAccount(null);
      return;
    }
    try {
      const res = await getCustomerBonuses(customerId);
      setAccount(res.data);
    } catch {
      setAccount(null);
    }
  }, [canQueryAccount, customerId]);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount]);

  const isLocked = isCancelled || isCompleted;

  if (bonusSpent > 0) {
    const handleRefund = async () => {
      try {
        setBusy(true);
        await refundOrderBonuses(orderId, 'Возврат бонусов из карточки заказа');
        onSuccess?.(`Возвращено бонусов: ${fmtByn(bonusSpent)} BYN`);
        onUpdated();
      } catch (err: unknown) {
        const msg = await getApiErrorMessage(err, 'Не удалось вернуть бонусы');
        onError?.(msg);
      } finally {
        setBusy(false);
      }
    };

    return (
      <div className="order-bonus-control">
        <div className="order-bonus-control__info">
          <strong>Списано бонусов: −{fmtByn(bonusSpent)} BYN</strong>
        </div>
        {!isLocked && (
          <button
            type="button"
            className="order-bonus-control__btn"
            disabled={busy}
            onClick={() => void handleRefund()}
          >
            {busy ? 'Возвращаем…' : 'Вернуть бонусы'}
          </button>
        )}
      </div>
    );
  }

  if (!canQueryAccount || !account || !account.eligible) {
    return null;
  }

  if (discountPercent > 0) {
    return (
      <div className="order-bonus-control">
        <span className="order-bonus-control__muted">
          Бонусы клиента: {fmtByn(account.balance)} BYN (списание недоступно при применённой скидке)
        </span>
      </div>
    );
  }

  const maxRedeem = Math.round(Math.min(account.balance, subtotal * account.maxRedeemRatio) * 100) / 100;
  if (maxRedeem <= 0) {
    return (
      <div className="order-bonus-control">
        <span className="order-bonus-control__muted">
          Бонусы клиента: {fmtByn(account.balance)} BYN
        </span>
      </div>
    );
  }

  const handleSpend = async (event: React.FormEvent) => {
    event.preventDefault();
    const raw = amountInput.trim();
    const parsed = raw === '' ? maxRedeem : Number(raw.replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed <= 0) {
      onError?.('Введите корректную сумму списания бонусов');
      return;
    }
    try {
      setBusy(true);
      const res = await spendOrderBonuses(orderId, parsed);
      setAmountInput('');
      onSuccess?.(`Списано бонусов: ${fmtByn(res.data.bonusSpent)} BYN`);
      onUpdated();
    } catch (err: unknown) {
      const msg = await getApiErrorMessage(err, 'Не удалось списать бонусы');
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="order-bonus-control">
      <div className="order-bonus-control__info">
        <span>
          Бонусы: <strong>{fmtByn(account.balance)} BYN</strong>
        </span>
        <span className="order-bonus-control__muted">
          (макс. {fmtByn(maxRedeem)} BYN, до {Math.round(account.maxRedeemRatio * 100)}%)
        </span>
      </div>
      <form className="order-bonus-control__form" onSubmit={(e) => void handleSpend(e)}>
        <input
          type="text"
          inputMode="decimal"
          className="order-bonus-control__input"
          placeholder={maxRedeem.toFixed(2)}
          value={amountInput}
          onChange={(e) => setAmountInput(e.target.value)}
          disabled={busy}
          aria-label="Сумма бонусов к списанию"
        />
        <button
          type="submit"
          className="order-bonus-control__btn order-bonus-control__btn--primary"
          disabled={busy}
        >
          {busy ? 'Списываем…' : 'Списать'}
        </button>
      </form>
    </div>
  );
};
