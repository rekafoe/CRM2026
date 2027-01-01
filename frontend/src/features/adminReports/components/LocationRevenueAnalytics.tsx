import React, { useState } from 'react';
import { MoneyAmount } from '../../../components/ui';
import type { LocationProfitabilityData, LocationRevenueData } from '../types';

interface LocationRevenueAnalyticsProps {
  data: LocationRevenueData | null;
  profitability?: LocationProfitabilityData | null;
}

export const LocationRevenueAnalytics: React.FC<LocationRevenueAnalyticsProps> = ({
  data,
  profitability,
}) => {
  const [showDetails, setShowDetails] = useState(false);

  const flows = profitability?.locations ?? [];
  const totalCompany = profitability?.totals.revenue ?? data?.company_total ?? 0;
  const totalTransfersRevenue = (profitability?.transfer_matrix ?? []).reduce((s, t) => s + t.revenue, 0);
  const totalTransfersOrders = (profitability?.transfer_matrix ?? []).reduce((s, t) => s + t.orders, 0);
  const sortedFallback = [...(data?.locations ?? [])].sort((a, b) => b.revenue - a.revenue);

  return (
    <div className="reports-metrics" style={{ marginBottom: '20px' }}>
      <h4 className="reports-metrics-title" style={{ fontSize: 18, marginBottom: 4 }}>
        Откуда приходят деньги на каждой точке
      </h4>
      <p className="reports-user-info" style={{ marginBottom: 16 }}>
        Отдельно показываем клиентов, которые пришли на саму точку, заказы, переданные с другой точки под оборудование, и онлайн-самовывоз.
      </p>

      {flows.length > 0 ? (
        <>
          {/* Карточки по каждой точке — сразу понятно без табличных кодов */}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 16, marginBottom: 18 }}>
            {flows.map((row) => {
              const isAddressPlus = row.pnl.as_sales_point >= 0;
              return (
                <div
                  key={row.department_id}
                  style={{
                    padding: 16,
                    borderRadius: 12,
                    border: '1px solid var(--border-color, #e2e8f0)',
                    background: 'var(--bg-primary, #fff)',
                  }}
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12 }}>
                    <strong style={{ fontSize: 16 }}>{row.name}</strong>
                    <span
                      style={{
                        padding: '3px 10px',
                        borderRadius: 8,
                        fontSize: 12,
                        fontWeight: 700,
                        color: isAddressPlus ? '#047857' : '#b91c1c',
                        background: isAddressPlus ? 'rgba(16, 185, 129, 0.12)' : 'rgba(220, 53, 69, 0.10)',
                      }}
                    >
                      {isAddressPlus ? 'Адрес в плюсе' : 'Адрес в минусе'}:{' '}
                      {row.pnl.as_sales_point > 0 ? '+' : ''}
                      <MoneyAmount value={row.pnl.as_sales_point} decimals={0} />
                    </span>
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 8, fontSize: 13 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>Пришли на точку и сделали здесь</span>
                      <span>
                        <b><MoneyAmount value={row.own_local.revenue} decimals={0} /></b>{' '}
                        <span className="reports-user-info">({row.own_local.orders} зак.)</span>
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>Пришли сюда → отдали делать на другую точку</span>
                      <span>
                        <b><MoneyAmount value={row.own_transferred_out.revenue} decimals={0} /></b>{' '}
                        <span className="reports-user-info">({row.own_transferred_out.orders} зак.)</span>
                      </span>
                    </div>
                    <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                      <span>Онлайн-заказы с выдачей здесь</span>
                      <span>
                        <b><MoneyAmount value={row.online_pickup.revenue} decimals={0} /></b>{' '}
                        <span className="reports-user-info">({row.online_pickup.orders} зак.)</span>
                      </span>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        paddingTop: 8,
                        marginTop: 4,
                        borderTop: '1px dashed var(--border-color, #cbd5e1)',
                      }}
                    >
                      <strong>Итого приносит сам адрес</strong>
                      <strong><MoneyAmount value={row.local_plus_online.revenue} decimals={0} /></strong>
                    </div>

                    <div style={{ display: 'flex', justifyContent: 'space-between', color: 'var(--text-secondary, #475569)' }}>
                      <span>+ Передали сюда с другой точки (под оборудование)</span>
                      <span>
                        <b><MoneyAmount value={row.transferred_in.revenue} decimals={0} /></b>{' '}
                        <span className="reports-user-info">({row.transferred_in.orders} зак.)</span>
                      </span>
                    </div>

                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        paddingTop: 8,
                        marginTop: 4,
                        borderTop: '1px solid var(--border-color, #e2e8f0)',
                      }}
                    >
                      <span>Расходы этой точки (аренда + ЗП + прочее)</span>
                      <strong style={{ color: '#b91c1c' }}>−<MoneyAmount value={row.expenses.total} decimals={0} /></strong>
                    </div>

                    <div className="reports-user-info" style={{ fontSize: 12, marginTop: 4 }}>
                      Оплаты на точке: касса <b><MoneyAmount value={row.payments.cash} decimals={0} /></b> · онлайн{' '}
                      <b><MoneyAmount value={row.payments.online} decimals={0} /></b> · безнал{' '}
                      <b><MoneyAmount value={row.payments.invoice} decimals={0} /></b>
                      {row.payments.debt > 0 && (
                        <> · долг <b><MoneyAmount value={row.payments.debt} decimals={0} /></b></>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Передачи между точками — компактно */}
          {profitability && profitability.transfer_matrix.length > 0 && (
            <div
              style={{
                padding: '12px 16px',
                borderRadius: 10,
                border: '1px solid var(--border-color, #e2e8f0)',
                background: 'var(--bg-secondary, #f8fafc)',
                marginBottom: 16,
                fontSize: 13,
              }}
            >
              <strong>Передачи между точками ({totalTransfersOrders} зак. на <MoneyAmount value={totalTransfersRevenue} decimals={0} />):</strong>{' '}
              {profitability.transfer_matrix.map((t, idx) => (
                <span key={`${t.from_department_id}-${t.to_department_id}`} style={{ marginLeft: idx > 0 ? 14 : 6 }}>
                  {t.from_name} → {t.to_name}: <b><MoneyAmount value={t.revenue} decimals={0} /></b> ({t.orders} зак.)
                </span>
              ))}
            </div>
          )}

          {/* Помесячная динамика — под спойлером, чтобы не загромождать экран */}
          {profitability && profitability.monthly_trend.length > 0 && (
            <div
              style={{
                borderRadius: 12,
                border: '1px solid var(--border-color, #e2e8f0)',
                background: 'var(--bg-secondary, #f8fafc)',
                padding: '12px 16px',
              }}
            >
              <button
                type="button"
                onClick={() => setShowDetails((v) => !v)}
                style={{
                  background: 'none',
                  border: 'none',
                  padding: 0,
                  cursor: 'pointer',
                  fontWeight: 600,
                  fontSize: 14,
                  color: 'var(--text-primary, #0f172a)',
                  display: 'flex',
                  alignItems: 'center',
                  gap: 8,
                }}
              >
                <span>{showDetails ? '▾' : '▸'}</span>
                <span>Показать динамику по точкам за последние {profitability.monthly_trend.length} мес.</span>
              </button>

              {showDetails && (
                <div className="reports-drilldown-table-wrap" style={{ marginTop: 12 }}>
                  <table className="reports-drilldown-table">
                    <thead>
                      <tr>
                        <th>Месяц</th>
                        <th>Точка</th>
                        <th>Свои клиенты</th>
                        <th>Переданные сюда</th>
                        <th>Онлайн-выдача</th>
                        <th>Расходы</th>
                        <th>Итог адреса</th>
                      </tr>
                    </thead>
                    <tbody>
                      {profitability.monthly_trend.flatMap((m) =>
                        m.locations.map((loc, idx) => (
                          <tr key={`${m.month}-${loc.department_id}`}>
                            <td>{idx === 0 ? <strong>{m.month}</strong> : ''}</td>
                            <td>{loc.name}</td>
                            <td><MoneyAmount value={loc.own_local + loc.own_transferred_out} decimals={0} /></td>
                            <td><MoneyAmount value={loc.transferred_in} decimals={0} /></td>
                            <td><MoneyAmount value={loc.online_pickup} decimals={0} /></td>
                            <td><MoneyAmount value={loc.expenses} decimals={0} /></td>
                            <td style={{ color: loc.pnl_sales_point >= 0 ? '#047857' : '#b91c1c', fontWeight: 600 }}>
                              {loc.pnl_sales_point > 0 ? '+' : ''}
                              <MoneyAmount value={loc.pnl_sales_point} decimals={0} />
                            </td>
                          </tr>
                        )),
                      )}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </>
      ) : (
        <div className="reports-drilldown-table-wrap" style={{ marginTop: 16 }}>
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Точка</th>
                <th>Заказов</th>
                <th>Выручка</th>
                <th>Доля</th>
              </tr>
            </thead>
            <tbody>
              {sortedFallback.map((row) => {
                const share = totalCompany > 0 ? (row.revenue / totalCompany) * 100 : 0;
                return (
                  <tr key={row.department_id}>
                    <td>{row.name}</td>
                    <td>{row.orders ?? '—'}</td>
                    <td><MoneyAmount value={row.revenue} decimals={0} /></td>
                    <td>{share.toFixed(1)}%</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};
