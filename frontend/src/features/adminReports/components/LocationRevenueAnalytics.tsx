import React from 'react';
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
  const flows = profitability?.locations ?? [];
  const totalCompany = profitability?.totals.revenue ?? data?.company_total ?? 0;
  const totalPaid = profitability?.totals.paid ?? 0;
  const unassignedTotal = profitability?.unassigned.total_revenue ?? data?.unassigned ?? 0;
  const totalTransfersRevenue = (profitability?.transfer_matrix ?? []).reduce((s, t) => s + t.revenue, 0);
  const totalTransfersOrders = (profitability?.transfer_matrix ?? []).reduce((s, t) => s + t.orders, 0);

  const sortedFallback = [...(data?.locations ?? [])].sort((a, b) => b.revenue - a.revenue);

  return (
    <div className="reports-metrics" style={{ marginBottom: '20px' }}>
      <h4 className="reports-metrics-title">Выручка и денежные потоки по точкам</h4>

      <div className="reports-metrics-grid">
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={totalCompany} decimals={0} />
          </div>
          <div className="reports-metric-label">Итого выручка по компании</div>
        </div>
        {profitability && (
          <div className="reports-metric">
            <div className="reports-metric-value">
              <MoneyAmount value={totalPaid} decimals={0} />
            </div>
            <div className="reports-metric-label">Фактически оплачено (все каналы)</div>
          </div>
        )}
        {profitability && (
          <div className="reports-metric">
            <div className="reports-metric-value">
              <MoneyAmount value={totalTransfersRevenue} decimals={0} />
            </div>
            <div className="reports-metric-label">
              Передано между точками ({totalTransfersOrders} зак.)
            </div>
          </div>
        )}
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={unassignedTotal} decimals={0} />
          </div>
          <div className="reports-metric-label">Без точки (онлайн-доставка / пул)</div>
        </div>
      </div>

      {/* Разбивка потоков X1 / X2 / Y / Z */}
      {flows.length > 0 ? (
        <>
          <div style={{ marginTop: 18 }}>
            <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 6 }}>
              Потоки заказов по источнику и исполнению (X / Y / Z)
            </h5>
            <p className="reports-user-info" style={{ marginBottom: 10 }}>
              <b>X1</b> — приняты и сделаны на точке · <b>X2</b> — приняты здесь, переданы на другую точку ·{' '}
              <b>Y</b> — переданы сюда с другой точки (под оборудование) · <b>Z</b> — онлайн-заказы с выдачей на точке.
            </p>
            <div className="reports-drilldown-table-wrap">
              <table className="reports-drilldown-table">
                <thead>
                  <tr>
                    <th>Точка</th>
                    <th title="CRM-заказы, созданные и выполненные на этой точке">X1 · Свои</th>
                    <th title="CRM-заказы, созданные на этой точке и переданные делать на другую точку">X2 · Отданы др. точке</th>
                    <th title="CRM-заказы, созданные на другой точке и переданные сюда под оборудование">Y · Переданы сюда</th>
                    <th title="Заказы с сайта, Telegram и Mini App с выдачей/исполнением на точке">Z · Онлайн-выдача</th>
                    <th title="X1 + X2 — сколько денег привёл локальный трафик точки">Трафик точки (X1+X2)</th>
                    <th title="X1 + Y + Z — вся выручка, прошедшая через точку по исполнению">Исполнение (X1+Y+Z)</th>
                  </tr>
                </thead>
                <tbody>
                  {flows.map((row) => {
                    const onlineParts: string[] = [];
                    if (row.online_pickup.by_source.website.orders > 0) {
                      onlineParts.push(`сайт ${row.online_pickup.by_source.website.orders}`);
                    }
                    if (row.online_pickup.by_source.telegram.orders > 0) {
                      onlineParts.push(`TG ${row.online_pickup.by_source.telegram.orders}`);
                    }
                    if (row.online_pickup.by_source.mini_app.orders > 0) {
                      onlineParts.push(`MiniApp ${row.online_pickup.by_source.mini_app.orders}`);
                    }
                    return (
                      <tr key={row.department_id}>
                        <td><strong>{row.name}</strong></td>
                        <td>
                          <div><MoneyAmount value={row.own_local.revenue} decimals={0} /></div>
                          <div className="reports-user-info">{row.own_local.orders} зак.</div>
                        </td>
                        <td>
                          <div><MoneyAmount value={row.own_transferred_out.revenue} decimals={0} /></div>
                          <div className="reports-user-info">{row.own_transferred_out.orders} зак.</div>
                        </td>
                        <td>
                          <div><MoneyAmount value={row.transferred_in.revenue} decimals={0} /></div>
                          <div className="reports-user-info">{row.transferred_in.orders} зак.</div>
                        </td>
                        <td>
                          <div><MoneyAmount value={row.online_pickup.revenue} decimals={0} /></div>
                          <div className="reports-user-info">
                            {row.online_pickup.orders} зак.{onlineParts.length > 0 ? ` (${onlineParts.join(', ')})` : ''}
                          </div>
                        </td>
                        <td>
                          <strong><MoneyAmount value={row.origin_total.revenue} decimals={0} /></strong>
                          <div className="reports-user-info">{row.origin_total.orders} зак.</div>
                        </td>
                        <td>
                          <strong><MoneyAmount value={row.fulfillment_total.revenue} decimals={0} /></strong>
                          <div className="reports-user-info">{row.fulfillment_total.orders} зак.</div>
                        </td>
                      </tr>
                    );
                  })}
                  {profitability && profitability.unassigned.total_orders > 0 && (
                    <tr>
                      <td>Без точки (доставка / пул)</td>
                      <td>—</td>
                      <td>—</td>
                      <td>—</td>
                      <td>
                        <MoneyAmount value={profitability.unassigned.online_revenue} decimals={0} />
                        <div className="reports-user-info">{profitability.unassigned.online_orders} зак.</div>
                      </td>
                      <td>
                        <MoneyAmount value={profitability.unassigned.crm_revenue} decimals={0} />
                        <div className="reports-user-info">{profitability.unassigned.crm_orders} зак.</div>
                      </td>
                      <td>
                        <MoneyAmount value={profitability.unassigned.total_revenue} decimals={0} />
                        <div className="reports-user-info">{profitability.unassigned.total_orders} зак.</div>
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          {/* Структура оплат по точкам: касса vs онлайн vs безнал vs долг */}
          <div style={{ marginTop: 18 }}>
            <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 6 }}>
              Структура оплат по заказам точек (почему касса отличается от выручки)
            </h5>
            <div className="reports-drilldown-table-wrap">
              <table className="reports-drilldown-table">
                <thead>
                  <tr>
                    <th>Точка</th>
                    <th>Касса (нал / терминал)</th>
                    <th>Онлайн-оплата</th>
                    <th>Безнал / счёт</th>
                    <th>Долг (недооплачено)</th>
                    <th>Итого по исполнению</th>
                  </tr>
                </thead>
                <tbody>
                  {flows.map((row) => (
                    <tr key={`pay-${row.department_id}`}>
                      <td><strong>{row.name}</strong></td>
                      <td><MoneyAmount value={row.payments.cash} decimals={0} /></td>
                      <td><MoneyAmount value={row.payments.online} decimals={0} /></td>
                      <td><MoneyAmount value={row.payments.invoice} decimals={0} /></td>
                      <td style={{ color: row.payments.debt > 0 ? '#b45309' : undefined }}>
                        <MoneyAmount value={row.payments.debt} decimals={0} />
                      </td>
                      <td><strong><MoneyAmount value={row.fulfillment_total.revenue} decimals={0} /></strong></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* Матрица перетоков между точками */}
          {profitability && profitability.transfer_matrix.length > 0 && (
            <div style={{ marginTop: 18 }}>
              <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 6 }}>
                Передачи заказов между точками (Откуда → Куда)
              </h5>
              <div className="reports-drilldown-table-wrap">
                <table className="reports-drilldown-table">
                  <thead>
                    <tr>
                      <th>Принят на точке</th>
                      <th>Передан на исполнение</th>
                      <th>Заказов</th>
                      <th>Сумма</th>
                    </tr>
                  </thead>
                  <tbody>
                    {profitability.transfer_matrix.map((t) => (
                      <tr key={`${t.from_department_id}-${t.to_department_id}`}>
                        <td>{t.from_name}</td>
                        <td>{t.to_name}</td>
                        <td>{t.orders}</td>
                        <td><strong><MoneyAmount value={t.revenue} decimals={0} /></strong></td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}

          {/* Помесячная динамика по точкам (6 мес.) */}
          {profitability && profitability.monthly_trend.length > 0 && (
            <div style={{ marginTop: 18 }}>
              <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 6 }}>
                Помесячная динамика по точкам (последние {profitability.monthly_trend.length} мес.)
              </h5>
              <div className="reports-drilldown-table-wrap">
                <table className="reports-drilldown-table">
                  <thead>
                    <tr>
                      <th>Месяц</th>
                      <th>Точка</th>
                      <th>Свои (X1+X2)</th>
                      <th>Переданы (Y)</th>
                      <th>Онлайн (Z)</th>
                      <th>Расходы точки</th>
                      <th>P&L адреса</th>
                      <th>P&L площадки</th>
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
                          <td style={{ color: loc.pnl_sales_point >= 0 ? 'var(--accent-primary)' : '#dc3545', fontWeight: 600 }}>
                            <MoneyAmount value={loc.pnl_sales_point} decimals={0} />
                          </td>
                          <td style={{ color: loc.pnl_production >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                            <MoneyAmount value={loc.pnl_production} decimals={0} />
                          </td>
                        </tr>
                      )),
                    )}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      ) : (
        /* Fallback если новый endpoint ещё не загружен */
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
