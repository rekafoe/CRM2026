import React, { useCallback, useEffect, useState } from 'react';
import {
  adjustCustomerBonuses,
  getCurrentUser,
  getCustomerBonuses,
  type CustomerBonusAccount,
  type CustomerBonusKind,
} from '../../api';
import { Alert, LoadingState } from '../common';
import { getApiErrorMessage } from '../../utils/downloadBlob';
import './CustomerBonusesCard.css';

interface CustomerBonusesCardProps {
  customerId: number;
}

const KIND_LABELS: Record<CustomerBonusKind, string> = {
  earned: 'Начислено',
  spent: 'Списано',
  refund: 'Возврат',
  adjust: 'Корректировка',
};

function fmtByn(value: number): string {
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

function fmtDate(value: string): string {
  const normalized = value && !value.includes('T') ? `${value.replace(' ', 'T')}Z` : value;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return value || '—';
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

export const CustomerBonusesCard: React.FC<CustomerBonusesCardProps> = ({ customerId }) => {
  const [account, setAccount] = useState<CustomerBonusAccount | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState(false);
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustNote, setAdjustNote] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const loadAccount = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const res = await getCustomerBonuses(customerId);
      setAccount(res.data);
    } catch (err: unknown) {
      const msg = await getApiErrorMessage(err, 'Не удалось загрузить бонусный счёт');
      setError(msg);
    } finally {
      setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    void loadAccount();
  }, [loadAccount]);

  useEffect(() => {
    let cancelled = false;
    getCurrentUser()
      .then((res) => {
        if (!cancelled) setIsAdmin(res.data?.role === 'admin');
      })
      .catch(() => {
        if (!cancelled) setIsAdmin(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleAdjust = async (event: React.FormEvent) => {
    event.preventDefault();
    setError(null);
    setSuccess(null);
    const parsed = Number(adjustAmount.trim().replace(',', '.'));
    if (!Number.isFinite(parsed) || parsed === 0) {
      setError('Введите ненулевую сумму (например 5 или -5)');
      return;
    }
    if (adjustNote.trim().length < 3) {
      setError('Укажите причину корректировки (минимум 3 символа)');
      return;
    }
    try {
      setSubmitting(true);
      const res = await adjustCustomerBonuses(customerId, {
        amount: parsed,
        note: adjustNote.trim(),
      });
      setAccount(res.data);
      setAdjustAmount('');
      setAdjustNote('');
      setSuccess('Баланс бонусов обновлён');
    } catch (err: unknown) {
      const msg = await getApiErrorMessage(err, 'Не удалось скорректировать бонусы');
      setError(msg);
    } finally {
      setSubmitting(false);
    }
  };

  if (loading) {
    return <LoadingState message="Загрузка бонусного счёта…" />;
  }

  if (!account) {
    return <Alert type="error">{error || 'Нет данных по бонусам'}</Alert>;
  }

  if (!account.eligible) {
    return (
      <div className="customer-bonuses">
        <Alert type="info">
          Бонусная система доступна только физическим лицам. Для юридических лиц начисление и списание отключены.
        </Alert>
      </div>
    );
  }

  const fillPercent = Math.min(100, Math.max(0, (account.balance / Math.max(1, account.cap)) * 100));

  return (
    <div className="customer-bonuses">
      {error && <Alert type="error">{error}</Alert>}
      {success && <Alert type="success">{success}</Alert>}

      <div className="customer-bonuses__summary">
        <div className="customer-bonuses__stat customer-bonuses__stat--balance">
          <span className="customer-bonuses__stat-label">Доступно бонусов</span>
          <span className="customer-bonuses__stat-value">{fmtByn(account.balance)} BYN</span>
          <span className="customer-bonuses__stat-hint">Потолок: {fmtByn(account.cap)} BYN</span>
          <progress
            className="customer-bonuses__progress"
            max={100}
            value={fillPercent}
            aria-label={`Накоплено ${Math.round(fillPercent)}% от лимита`}
          />
        </div>
        <div className="customer-bonuses__stat">
          <span className="customer-bonuses__stat-label">Ожидается к начислению</span>
          <span className="customer-bonuses__stat-value">+{fmtByn(account.pendingEarn)} BYN</span>
          <span className="customer-bonuses__stat-hint">После выполнения / выдачи заказа</span>
        </div>
        <div className="customer-bonuses__stat">
          <span className="customer-bonuses__stat-label">Всего начислено</span>
          <span className="customer-bonuses__stat-value">{fmtByn(account.totalEarned)} BYN</span>
        </div>
        <div className="customer-bonuses__stat">
          <span className="customer-bonuses__stat-label">Всего списано</span>
          <span className="customer-bonuses__stat-value">{fmtByn(account.totalSpent)} BYN</span>
          {account.totalRefunded > 0 ? (
            <span className="customer-bonuses__stat-hint">Возвращено: {fmtByn(account.totalRefunded)} BYN</span>
          ) : null}
        </div>
      </div>

      <div className="customer-bonuses__rules">
        <span>Начисление: <strong>{Math.round(account.earnRate * 100)}%</strong> с оплаченной суммы товаров</span>
        <span>Макс. баланс: <strong>{fmtByn(account.cap)} BYN</strong></span>
        <span>Макс. списание: <strong>{Math.round(account.maxRedeemRatio * 100)}%</strong> заказа</span>
        <span>Со скидкой / юрлицам бонусы не списываются</span>
      </div>

      {isAdmin && (
        <div className="customer-bonuses__adjust">
          <h3 className="customer-bonuses__adjust-title">Ручная корректировка (админ)</h3>
          <form className="customer-bonuses__adjust-form" onSubmit={(e) => void handleAdjust(e)}>
            <input
              type="text"
              inputMode="decimal"
              className="customer-bonuses__input customer-bonuses__input--amount"
              placeholder="+10 или -5"
              value={adjustAmount}
              onChange={(e) => setAdjustAmount(e.target.value)}
              disabled={submitting}
            />
            <input
              type="text"
              className="customer-bonuses__input customer-bonuses__input--note"
              placeholder="Причина корректировки (обязательно)"
              value={adjustNote}
              onChange={(e) => setAdjustNote(e.target.value)}
              disabled={submitting}
            />
            <button type="submit" className="lg-btn" disabled={submitting}>
              {submitting ? 'Сохраняем…' : 'Применить'}
            </button>
          </form>
        </div>
      )}

      <div className="customer-bonuses__table-wrap">
        {account.transactions.length === 0 ? (
          <div className="customer-bonuses__empty">Операций по бонусам пока нет</div>
        ) : (
          <table className="customer-bonuses__table">
            <thead>
              <tr>
                <th>Дата</th>
                <th>Операция</th>
                <th>Сумма</th>
                <th>Заказ</th>
                <th>Комментарий</th>
                <th>Кто провёл</th>
              </tr>
            </thead>
            <tbody>
              {account.transactions.map((tx) => {
                const isMinus = tx.kind === 'spent' || (tx.kind === 'adjust' && tx.amount < 0);
                const absVal = Math.abs(tx.amount);
                return (
                  <tr key={tx.id}>
                    <td>{fmtDate(tx.createdAt)}</td>
                    <td>
                      <span className={`customer-bonuses__badge customer-bonuses__badge--${tx.kind}`}>
                        {KIND_LABELS[tx.kind]}
                      </span>
                    </td>
                    <td className={isMinus ? 'customer-bonuses__amount--minus' : 'customer-bonuses__amount--plus'}>
                      {isMinus ? '−' : '+'}
                      {fmtByn(absVal)} BYN
                    </td>
                    <td>{tx.orderNumber || (tx.orderId ? `#${tx.orderId}` : '—')}</td>
                    <td>{tx.note || '—'}</td>
                    <td>{tx.createdByName || 'Система'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
};
