import React from 'react';
import { Customer } from '../../../../types';
import { MoneyAmount } from '../../../ui';
import { LegalCustomerLedgerCard } from '../../../customers/LegalCustomerLedgerCard';

export interface CustomerDetailMetrics {
  ordersCount: number;
  averageCheck: number;
  averageIntervalDays: number | null;
}

interface CustomerDetailOverviewPanelProps {
  customer: Customer;
  displayName: string;
  customerMetrics: CustomerDetailMetrics;
}

export const CustomerDetailOverviewPanel: React.FC<CustomerDetailOverviewPanelProps> = ({
  customer,
  displayName,
  customerMetrics,
}) => {
  const typeLabel = customer.type === 'legal' ? 'Юридическое лицо' : 'Физическое лицо';
  const personalDiscount = Number(customer.discount_percent ?? 0);
  const customerNotes = (customer.notes || '').trim();

  return (
    <div>
      <div className="customer-detail-view__section-head">
        <h2 className="customer-detail-view__title">{displayName}</h2>
        <p className="customer-detail-view__subtitle">
          {typeLabel}
          {personalDiscount > 0 ? (
            <span className="customer-overview-discount-pill">
              Персональная скидка: −{personalDiscount}%
            </span>
          ) : null}
        </p>
        {customerNotes ? (
          <div className="customer-overview-note">
            <div className="customer-overview-note__title">Заметка по клиенту</div>
            <div className="customer-overview-note__text">{customerNotes}</div>
          </div>
        ) : null}
        {customer.type === 'legal' && (
          <LegalCustomerLedgerCard customerId={customer.id} />
        )}
      </div>

      <div className="customers-summary customer-detail-view__summary">
        <div className="customers-summary-card">
          <div className="customers-summary-title">Средний чек</div>
          <div className="customers-summary-value">
            {customerMetrics.ordersCount > 0 ? <MoneyAmount value={customerMetrics.averageCheck} /> : '—'}
          </div>
        </div>
        <div className="customers-summary-card">
          <div className="customers-summary-title">Периодичность заказов</div>
          <div className="customers-summary-value">
            {customerMetrics.averageIntervalDays === null
              ? '—'
              : `${customerMetrics.averageIntervalDays.toFixed(1)} дн.`}
          </div>
        </div>
        <div className="customers-summary-card">
          <div className="customers-summary-title">Всего заказов (в периоде)</div>
          <div className="customers-summary-value">{customerMetrics.ordersCount}</div>
        </div>
      </div>
    </div>
  );
};
