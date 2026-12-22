import React, { useCallback, useEffect, useMemo, useState } from 'react';
import type { Order } from '../../types';
import type {
  DiscountApprovalRequest,
  EffectiveDiscountRoleLimit,
  ItemDiscountReason,
  OrderDiscountBreakdown,
} from '../../types/legalDiscounts';
import {
  cancelDiscountApprovalRequest,
  createDiscountApprovalRequest,
  decideDiscountApprovalRequest,
  getDiscountApprovalRequests,
  getMyDiscountRoleLimit,
  previewOrderLegalDiscount,
  recalculateOrderLegalDiscount,
  setOrderDiscountLock,
} from '../../services/legalDiscountsApi';
import { getApiErrorMessage } from '../../utils/downloadBlob';
import './OrderLegalDiscountCard.css';

interface OrderLegalDiscountCardProps {
  order: Order;
  isAdmin: boolean;
  onUpdated: () => void;
  onSuccess: (msg: string) => void;
  onError: (msg: string) => void;
}

function fmtByn(value: number): string {
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

const REASON_LABELS: Record<ItemDiscountReason, string> = {
  applied: 'Применена',
  no_discount: 'Без скидки',
  excluded_design: 'Исключено: макет / дизайн',
  excluded_urgent: 'Исключено: срочный тариф',
  policy_forbidden: 'Запрещено политикой тарифа',
  best_of_kept_price_type: 'Оставлен тариф (выгоднее скидки)',
  best_of_legal_discount_won: 'Скидка юрлица выгоднее тарифа',
  contract_rule_excluded: 'Исключено условием договора',
  contract_fixed_price: 'Фиксированная спеццена по договору',
  contract_price_type_override: 'Спецтариф по договору',
  contract_rule_percent: 'Спецскидка по договору',
  item_volume_promo: 'Акция за объём позиции',
};

function parseBreakdown(raw: string | null | undefined): OrderDiscountBreakdown | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as OrderDiscountBreakdown) : null;
  } catch {
    return null;
  }
}

export const OrderLegalDiscountCard: React.FC<OrderLegalDiscountCardProps> = ({
  order,
  isAdmin,
  onUpdated,
  onSuccess,
  onError,
}) => {
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [preview, setPreview] = useState<OrderDiscountBreakdown | null>(null);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const [unlockReason, setUnlockReason] = useState('');
  const [approvalOpen, setApprovalOpen] = useState(false);
  const [approvalPercent, setApprovalPercent] = useState('15');
  const [approvalReason, setApprovalReason] = useState('');
  const [pendingApproval, setPendingApproval] = useState<DiscountApprovalRequest | null>(null);
  const [myLimit, setMyLimit] = useState<EffectiveDiscountRoleLimit | null>(null);

  const storedBreakdown = useMemo(
    () => parseBreakdown(order.discount_breakdown_json),
    [order.discount_breakdown_json],
  );
  const breakdown = storedBreakdown ?? preview;
  const isLocked = Boolean(order.discount_locked);

  const shouldShow =
    order.customer?.type === 'legal' ||
    order.payment_channel === 'invoice' ||
    order.discount_source === 'auto_legal' ||
    order.discount_source === 'approved_override' ||
    isLocked ||
    Boolean(order.discount_breakdown_json) ||
    Boolean(pendingApproval);

  const loadApprovalsAndLimit = useCallback(async () => {
    try {
      const [appsRes, limRes] = await Promise.all([
        getDiscountApprovalRequests({ orderId: order.id, status: 'pending', limit: 5 }).catch(() => ({
          data: [] as DiscountApprovalRequest[],
        })),
        getMyDiscountRoleLimit().catch(() => ({ data: null as EffectiveDiscountRoleLimit | null })),
      ]);
      setPendingApproval(appsRes.data[0] ?? null);
      setMyLimit(limRes.data);
    } catch {
      // ignore
    }
  }, [order.id]);

  useEffect(() => {
    void loadApprovalsAndLimit();
  }, [loadApprovalsAndLimit]);

  if (!shouldShow) return null;

  const canUnlock = isAdmin || Boolean(myLimit?.canUnlockOrderDiscount);
  const canApprove = isAdmin || Boolean(myLimit?.canApprove);

  const itemNamesById = new Map<number, string>();
  for (const item of order.items || []) {
    const p = item.params || {};
    const label = String(p.productName || p.description || item.type || `#${item.id}`);
    itemNamesById.set(item.id, label);
  }

  const handleToggleExpand = async () => {
    const next = !expanded;
    setExpanded(next);
    if (next && !storedBreakdown && !preview) {
      try {
        setBusy(true);
        const res = await previewOrderLegalDiscount(order.id);
        setPreview(res.data);
      } catch {
        // Нет предпросмотра для не-юрлица / пустой БД — просто показываем пустое состояние
      } finally {
        setBusy(false);
      }
    }
  };

  const handleRecalculate = async (force = false) => {
    try {
      setBusy(true);
      const res = await recalculateOrderLegalDiscount(order.id, force);
      setPreview(res.data.breakdown ?? null);
      if (res.data.applied) {
        onSuccess(
          `Скидка юрлица пересчитана: −${fmtByn(res.data.breakdown?.totalDiscountAmount ?? 0)} BYN`,
        );
      } else if (res.data.reason === 'locked') {
        onError('Скидка заказа зафиксирована. Снять замок может администратор.');
      } else if (res.data.reason === 'manual_override') {
        onError('На заказе стоит ручная скидка или наценка. Нажмите «Вернуть авто-скидку», чтобы сбросить.');
      } else {
        onSuccess('Пересчёт выполнен: авто-скидка юрлица не применена');
      }
      onUpdated();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось пересчитать скидку юрлица'));
    } finally {
      setBusy(false);
    }
  };

  const handleLock = async () => {
    try {
      setBusy(true);
      await setOrderDiscountLock(order.id, { locked: true, reason: 'manual_lock' });
      onSuccess('Скидка заказа зафиксирована');
      onUpdated();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось зафиксировать скидку'));
    } finally {
      setBusy(false);
    }
  };

  const handleUnlock = async () => {
    const clean = unlockReason.trim();
    if (!clean) {
      onError('Укажите причину снятия замка скидки');
      return;
    }
    try {
      setBusy(true);
      await setOrderDiscountLock(order.id, { locked: false, reason: clean });
      setUnlockOpen(false);
      setUnlockReason('');
      onSuccess('Замок скидки снят');
      onUpdated();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось снять замок скидки'));
    } finally {
      setBusy(false);
    }
  };

  const handleRequestApproval = async () => {
    const pct = Number(approvalPercent.replace(',', '.'));
    const clean = approvalReason.trim();
    if (!Number.isFinite(pct) || pct <= 0 || pct > 50) {
      onError('Укажите процент скидки от 0.1 до 50');
      return;
    }
    if (clean.length < 3) {
      onError('Укажите причину запроса (минимум 3 символа)');
      return;
    }
    try {
      setBusy(true);
      await createDiscountApprovalRequest(order.id, {
        requestedDiscountPercent: pct,
        reason: clean,
      });
      setApprovalOpen(false);
      setApprovalReason('');
      await loadApprovalsAndLimit();
      onSuccess(`Заявка на скидку ${pct}% отправлена руководителю`);
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось отправить заявку на согласование'));
    } finally {
      setBusy(false);
    }
  };

  const handleDecidePending = async (decision: 'approved' | 'rejected') => {
    if (!pendingApproval) return;
    try {
      setBusy(true);
      await decideDiscountApprovalRequest(pendingApproval.id, { decision });
      await loadApprovalsAndLimit();
      onSuccess(
        decision === 'approved'
          ? `Скидка ${pendingApproval.requestedDiscountPercent}% одобрена`
          : 'Заявка отклонена',
      );
      onUpdated();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось обработать заявку'));
    } finally {
      setBusy(false);
    }
  };

  const handleCancelPending = async () => {
    if (!pendingApproval) return;
    try {
      setBusy(true);
      await cancelDiscountApprovalRequest(pendingApproval.id);
      await loadApprovalsAndLimit();
      onSuccess('Заявка отозвана');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось отозвать заявку'));
    } finally {
      setBusy(false);
    }
  };

  const hasManualOverride =
    order.discount_source === 'manual' || Number(order.discount_percent ?? 0) < 0;

  return (
    <div className="order-legal-discount">
      <div className="order-legal-discount__head">
        <div className="order-legal-discount__info">
          <strong>
            {breakdown && breakdown.totalDiscountAmount > 0
              ? `Скидка юрлица: −${fmtByn(breakdown.totalDiscountAmount)} BYN (${breakdown.effectiveOrderPercent}%)`
              : 'Скидка юрлица: не применена'}
          </strong>
          {breakdown?.contractNumber && (
            <span className="order-legal-discount__muted">Договор №{breakdown.contractNumber}</span>
          )}
          {breakdown && breakdown.chosenOrderDiscountPercent > 0 && (
            <span className="order-legal-discount__badge order-legal-discount__badge--ok">
              Расчётная: {breakdown.chosenOrderDiscountPercent}%
            </span>
          )}
          {order.discount_source === 'approved_override' && (
            <span className="order-legal-discount__badge order-legal-discount__badge--ok">
              Согласована скидка {order.discount_percent}%
            </span>
          )}
          {pendingApproval && (
            <span className="order-legal-discount__badge order-legal-discount__badge--warn">
              На согласовании: {pendingApproval.requestedDiscountPercent}%
            </span>
          )}
          {isLocked && (
            <span className="order-legal-discount__badge order-legal-discount__badge--locked">
              Зафиксирована
            </span>
          )}
          {breakdown?.hasMarginClamp && (
            <span className="order-legal-discount__badge order-legal-discount__badge--warn">
              Подрезано Margin Guard
            </span>
          )}
          {breakdown?.requiresApproval && (
            <span className="order-legal-discount__badge order-legal-discount__badge--warn">
              Требует согласования
            </span>
          )}
          {breakdown?.hasMarginWarning && !breakdown.hasMarginClamp && (
            <span className="order-legal-discount__badge order-legal-discount__badge--warn">
              Ниже мин. маржи
            </span>
          )}
        </div>

        <div className="order-legal-discount__actions">
          <button
            type="button"
            className="order-legal-discount__btn"
            disabled={busy}
            onClick={handleToggleExpand}
          >
            {expanded ? 'Скрыть' : 'Подробнее'}
          </button>
          {!isLocked && !hasManualOverride && (
            <button
              type="button"
              className="order-legal-discount__btn order-legal-discount__btn--primary"
              disabled={busy}
              onClick={() => handleRecalculate(false)}
            >
              Пересчитать
            </button>
          )}
          {!isLocked && hasManualOverride && (
            <button
              type="button"
              className="order-legal-discount__btn"
              disabled={busy}
              onClick={() => handleRecalculate(true)}
            >
              Вернуть авто-скидку
            </button>
          )}
          {!isLocked && (
            <button
              type="button"
              className="order-legal-discount__btn"
              disabled={busy}
              onClick={handleLock}
            >
              Зафиксировать
            </button>
          )}
          {!isLocked && !pendingApproval && (
            <button
              type="button"
              className="order-legal-discount__btn"
              disabled={busy}
              onClick={() => setApprovalOpen((v) => !v)}
            >
              Запросить скидку
            </button>
          )}
          {isLocked && canUnlock && (
            <button
              type="button"
              className="order-legal-discount__btn"
              disabled={busy}
              onClick={() => setUnlockOpen((v) => !v)}
            >
              Снять замок
            </button>
          )}
        </div>
      </div>

      {pendingApproval && (
        <div className="order-legal-discount__unlock">
          <span className="order-legal-discount__muted">
            Заявка #{pendingApproval.id}: <strong>{pendingApproval.requestedDiscountPercent}%</strong> —{' '}
            {pendingApproval.reason}
          </span>
          {canApprove && (
            <>
              <button
                type="button"
                className="order-legal-discount__btn order-legal-discount__btn--primary"
                disabled={busy}
                onClick={() => handleDecidePending('approved')}
              >
                Одобрить
              </button>
              <button
                type="button"
                className="order-legal-discount__btn"
                disabled={busy}
                onClick={() => handleDecidePending('rejected')}
              >
                Отклонить
              </button>
            </>
          )}
          <button
            type="button"
            className="order-legal-discount__btn"
            disabled={busy}
            onClick={handleCancelPending}
          >
            Отозвать
          </button>
        </div>
      )}

      {approvalOpen && !isLocked && !pendingApproval && (
        <div className="order-legal-discount__unlock">
          <input
            type="number"
            className="order-legal-discount__input"
            style={{ flex: '0 0 84px' }}
            min={1}
            max={50}
            step={0.5}
            placeholder="%"
            value={approvalPercent}
            onChange={(e) => setApprovalPercent(e.target.value)}
          />
          <input
            type="text"
            className="order-legal-discount__input"
            placeholder="Причина запроса (например, крупный повторный клиент)"
            value={approvalReason}
            onChange={(e) => setApprovalReason(e.target.value)}
          />
          <button
            type="button"
            className="order-legal-discount__btn order-legal-discount__btn--primary"
            disabled={busy}
            onClick={handleRequestApproval}
          >
            Отправить
          </button>
          <button
            type="button"
            className="order-legal-discount__btn"
            onClick={() => setApprovalOpen(false)}
          >
            Отмена
          </button>
        </div>
      )}

      {unlockOpen && isLocked && canUnlock && (
        <div className="order-legal-discount__unlock">
          <input
            type="text"
            className="order-legal-discount__input"
            placeholder="Причина снятия замка (обязательно)"
            value={unlockReason}
            onChange={(e) => setUnlockReason(e.target.value)}
          />
          <button
            type="button"
            className="order-legal-discount__btn order-legal-discount__btn--primary"
            disabled={busy}
            onClick={handleUnlock}
          >
            Подтвердить
          </button>
          <button
            type="button"
            className="order-legal-discount__btn"
            onClick={() => {
              setUnlockOpen(false);
              setUnlockReason('');
            }}
          >
            Отмена
          </button>
        </div>
      )}

      {expanded && (
        <div className="order-legal-discount__table-wrap">
          {breakdown && breakdown.items.length > 0 ? (
            <table className="order-legal-discount__table">
              <thead>
                <tr>
                  <th>Позиция</th>
                  <th>Тариф</th>
                  <th>База</th>
                  <th>Итог</th>
                  <th>Скидка</th>
                  <th>Статус</th>
                </tr>
              </thead>
              <tbody>
                {breakdown.items.map((item) => (
                  <tr key={item.itemId}>
                    <td>{itemNamesById.get(item.itemId) ?? `#${item.itemId}`}</td>
                    <td>{item.priceTypeKey}</td>
                    <td>{fmtByn(item.baseTotalCost)} BYN</td>
                    <td>
                      <strong>{fmtByn(item.finalTotalCost)} BYN</strong>
                    </td>
                    <td>
                      {item.discountAmount > 0
                        ? `−${fmtByn(item.discountAmount)} BYN (${item.effectivePercent}%)`
                        : '—'}
                    </td>
                    <td>
                      {REASON_LABELS[item.reason] ?? item.reason}
                      {item.marginClamped && item.minAllowedPrice != null && (
                        <> · мин. цена {fmtByn(item.minAllowedPrice)} BYN</>
                      )}
                      {!item.marginClamped && item.marginWarning && item.minAllowedPrice != null && (
                        <> · ниже порога {fmtByn(item.minAllowedPrice)} BYN</>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <div style={{ padding: '10px 12px' }} className="order-legal-discount__muted">
              {busy ? 'Считаем предпросмотр…' : 'Нет данных по позициям для расчёта скидки юрлица.'}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
