import React, { useState } from 'react';
import { applyOrderPromoCode } from '../../api';
import { getApiErrorMessage } from '../../utils/downloadBlob';
import './OrderBonusControl.css';

interface OrderPromoCodeControlProps {
  orderId: number;
  discountPercent?: number;
  bonusSpent?: number;
  isCancelled?: boolean;
  isCompleted?: boolean;
  onUpdated: () => void;
  onError?: (message: string) => void;
  onSuccess?: (message: string) => void;
}

export const OrderPromoCodeControl: React.FC<OrderPromoCodeControlProps> = ({
  orderId,
  discountPercent = 0,
  bonusSpent = 0,
  isCancelled = false,
  isCompleted = false,
  onUpdated,
  onError,
  onSuccess,
}) => {
  const [codeInput, setCodeInput] = useState('');
  const [busy, setBusy] = useState(false);

  if (isCancelled || isCompleted) {
    return null;
  }

  const handleApply = async (event: React.FormEvent) => {
    event.preventDefault();
    const trimmed = codeInput.trim();
    if (!trimmed) {
      onError?.('Введите промокод');
      return;
    }
    try {
      setBusy(true);
      const res = await applyOrderPromoCode(orderId, trimmed);
      setCodeInput('');
      onSuccess?.(`Промокод ${res.data.promoCode} применён: скидка ${res.data.discountPercent}%`);
      onUpdated();
    } catch (err: unknown) {
      const msg = await getApiErrorMessage(err, 'Не удалось применить промокод');
      onError?.(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="order-bonus-control">
      <div className="order-bonus-control__info">
        <span>Промокод</span>
        {discountPercent > 0 && (
          <span className="order-bonus-control__muted">
            (текущая скидка: {discountPercent}%)
          </span>
        )}
        {bonusSpent > 0 && (
          <span className="order-bonus-control__muted">
            (сначала верните списанные бонусы)
          </span>
        )}
      </div>
      <form className="order-bonus-control__form" onSubmit={(e) => void handleApply(e)}>
        <input
          type="text"
          className="order-bonus-control__input"
          style={{ width: 132 }}
          placeholder="sorry30"
          value={codeInput}
          onChange={(e) => setCodeInput(e.target.value)}
          disabled={busy || bonusSpent > 0}
          aria-label="Промокод для заказа"
        />
        <button
          type="submit"
          className="order-bonus-control__btn order-bonus-control__btn--primary"
          disabled={busy || bonusSpent > 0}
        >
          {busy ? 'Применяем…' : 'Применить'}
        </button>
      </form>
    </div>
  );
};
