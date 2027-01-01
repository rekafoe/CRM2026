import React, { useEffect, useMemo, useState } from 'react';
import { MoneyAmount } from '../../../components/ui';
import type { LocationFlowRow, LocationProfitabilityData, PnLData } from '../types';

interface PnLAnalyticsProps {
  data: PnLData | null;
  profitability?: LocationProfitabilityData | null;
  includePayroll: boolean;
  includeCogs: boolean;
}

type AttributionModel = 'sales_point' | 'production' | 'split_50_50';

function computeAttributedRevenue(
  loc: LocationFlowRow,
  model: AttributionModel,
  onlineAttributionPct: number,
): number {
  const onlineShare = Math.max(0, Math.min(100, onlineAttributionPct)) / 100;
  const onlinePart = loc.online_pickup.revenue * onlineShare;
  if (model === 'sales_point') {
    return loc.own_local.revenue + loc.own_transferred_out.revenue + onlinePart;
  }
  if (model === 'production') {
    return loc.own_local.revenue + loc.transferred_in.revenue + onlinePart;
  }
  return (
    loc.own_local.revenue
    + 0.5 * loc.own_transferred_out.revenue
    + 0.5 * loc.transferred_in.revenue
    + onlinePart
  );
}

function computeAvgMonthlyAttributedRevenue(
  loc: LocationFlowRow,
  model: AttributionModel,
  onlineAttributionPct: number,
): number {
  const onlineShare = Math.max(0, Math.min(100, onlineAttributionPct)) / 100;
  const onlinePart = loc.avg_monthly.online_pickup_revenue * onlineShare;
  if (model === 'sales_point') {
    return loc.avg_monthly.own_local_revenue + loc.avg_monthly.own_transferred_out_revenue + onlinePart;
  }
  if (model === 'production') {
    return loc.avg_monthly.own_local_revenue + loc.avg_monthly.transferred_in_revenue + onlinePart;
  }
  return (
    loc.avg_monthly.own_local_revenue
    + 0.5 * loc.avg_monthly.own_transferred_out_revenue
    + 0.5 * loc.avg_monthly.transferred_in_revenue
    + onlinePart
  );
}

export const PnLAnalytics: React.FC<PnLAnalyticsProps> = ({
  data,
  profitability,
  includePayroll,
  includeCogs,
}) => {
  const [model, setModel] = useState<AttributionModel>('sales_point');
  const [extraCogsPct, setExtraCogsPct] = useState<number>(0);
  const [onlineAttributionPct, setOnlineAttributionPct] = useState<number>(100);
  const [expandedDeptId, setExpandedDeptId] = useState<number | null>(null);
  const [showModelSettings, setShowModelSettings] = useState(false);

  const locations = profitability?.locations ?? [];
  const defaultTargetDeptId = useMemo(() => {
    if (locations.length === 0) return null;
    const sortedByPnl = [...locations].sort((a, b) => a.avg_monthly.pnl_sales_point - b.avg_monthly.pnl_sales_point);
    return sortedByPnl[0].department_id;
  }, [locations]);

  const [selectedDeptId, setSelectedDeptId] = useState<number | null>(null);
  const effectiveDeptId = selectedDeptId ?? defaultTargetDeptId;
  const selectedLoc = useMemo(
    () => locations.find((l) => l.department_id === effectiveDeptId) ?? null,
    [locations, effectiveDeptId],
  );

  const [monthlyExpensesOverride, setMonthlyExpensesOverride] = useState<string>('');
  const [depositAmount, setDepositAmount] = useState<number>(9000);
  const [moveCost, setMoveCost] = useState<number>(1500);
  const [newLocationMonthlyCost, setNewLocationMonthlyCost] = useState<number>(6000);
  const [retainedTrafficPct, setRetainedTrafficPct] = useState<number>(60);

  useEffect(() => {
    setMonthlyExpensesOverride('');
  }, [effectiveDeptId]);

  const cogsFactor = Math.max(0, Math.min(80, extraCogsPct)) / 100;

  const computedLocations = useMemo(() => {
    return locations.map((loc) => {
      const revenue = computeAttributedRevenue(loc, model, onlineAttributionPct);
      const estimatedCogs = revenue * cogsFactor;
      const grossProfit = revenue - estimatedCogs;
      const directExpenses = loc.expenses.total;
      const netResult = grossProfit - directExpenses;
      return {
        loc,
        revenue,
        grossProfit,
        directExpenses,
        netResult,
      };
    });
  }, [locations, model, onlineAttributionPct, cogsFactor]);

  const decisionCalc = useMemo(() => {
    if (!selectedLoc) return null;
    const avgRev = computeAvgMonthlyAttributedRevenue(selectedLoc, model, onlineAttributionPct);
    const avgGrossProfit = avgRev * (1 - cogsFactor);
    const crmMonthlyExp = selectedLoc.avg_monthly.expenses;
    const parsedOverride = monthlyExpensesOverride.trim() === '' ? null : Number(monthlyExpensesOverride);
    const currentMonthlyExp = parsedOverride != null && Number.isFinite(parsedOverride) && parsedOverride >= 0
      ? parsedOverride
      : crmMonthlyExp;

    const currentMonthlyNet = avgGrossProfit - currentMonthlyExp;

    const retainFactor = Math.max(0, Math.min(100, retainedTrafficPct)) / 100;
    const newLocGrossProfit = avgGrossProfit * retainFactor;
    const newLocMonthlyNet = newLocGrossProfit - newLocationMonthlyCost;
    const upfrontMoveLoss = depositAmount + moveCost;
    const monthlyImprovementMove = newLocMonthlyNet - currentMonthlyNet;
    const monthlyImprovementClose = -currentMonthlyNet;

    const depositBurnMonths = currentMonthlyNet < 0 ? depositAmount / Math.abs(currentMonthlyNet) : null;
    const movePaybackMonths = monthlyImprovementMove > 0 ? upfrontMoveLoss / monthlyImprovementMove : null;
    const closePaybackMonths = monthlyImprovementClose > 0 ? upfrontMoveLoss / monthlyImprovementClose : null;

    const horizons = [3, 6, 12].map((months) => ({
      months,
      stay: currentMonthlyNet * months,
      move: -upfrontMoveLoss + newLocMonthlyNet * months,
      close: -upfrontMoveLoss,
    }));

    return {
      monthsCount: selectedLoc.avg_monthly.months_count,
      avgGrossProfit,
      crmMonthlyExp,
      currentMonthlyExp,
      currentMonthlyNet,
      depositBurnMonths,
      movePaybackMonths,
      closePaybackMonths,
      horizons,
    };
  }, [
    selectedLoc,
    model,
    onlineAttributionPct,
    cogsFactor,
    monthlyExpensesOverride,
    depositAmount,
    moveCost,
    newLocationMonthlyCost,
    retainedTrafficPct,
  ]);

  const fallbackSorted = [...(data?.locations ?? [])].sort((a, b) => b.result - a.result);
  const companyWideExp = profitability?.company_wide_expenses.total ?? data?.company_wide.expenses_total ?? data?.company_wide.expenses ?? 0;

  return (
    <div className="reports-metrics" style={{ marginBottom: '20px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 12 }}>
        <div>
          <h4 className="reports-metrics-title" style={{ fontSize: 18, marginBottom: 2 }}>
            Рентабельность точек (прибыль и убыток)
          </h4>
          <div className="reports-user-info">
            Нажмите на строку точки, чтобы увидеть детализацию её расходов.
          </div>
        </div>
        {locations.length > 0 && (
          <button
            type="button"
            className="reports-filter-reset"
            onClick={() => setShowModelSettings((v) => !v)}
          >
            {showModelSettings ? 'Скрыть настройки расчёта' : 'Настройки расчёта'}
          </button>
        )}
      </div>

      {/* Сворачиваемые настройки модели */}
      {showModelSettings && locations.length > 0 && (
        <div
          style={{
            marginBottom: 16,
            padding: 14,
            borderRadius: 10,
            border: '1px solid var(--border-color, #e2e8f0)',
            background: 'var(--bg-secondary, #f8fafc)',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>
            <label className="reports-thresholds__item" style={{ minWidth: 260 }}>
              Как считать выручку точки
              <select
                className="reports-filter-input"
                value={model}
                onChange={(e) => setModel(e.target.value as AttributionModel)}
              >
                <option value="sales_point">Только трафик адреса (свои + онлайн-выдача)</option>
                <option value="production">Вместе с заказами, переданными с другой точки</option>
                <option value="split_50_50">Делить переданные заказы 50/50 между точками</option>
              </select>
            </label>
            <label className="reports-thresholds__item" style={{ minWidth: 190 }}>
              Себестоимость материалов (%)
              <input
                type="number"
                min={0}
                max={80}
                step={5}
                className="reports-filter-input"
                value={extraCogsPct}
                onChange={(e) => setExtraCogsPct(Math.max(0, Math.min(80, Number(e.target.value) || 0)))}
              />
            </label>
            <label className="reports-thresholds__item" style={{ minWidth: 220 }}>
              Доля онлайн-выдачи, привязанная к точке (%)
              <input
                type="number"
                min={0}
                max={100}
                step={10}
                className="reports-filter-input"
                value={onlineAttributionPct}
                onChange={(e) => setOnlineAttributionPct(Math.max(0, Math.min(100, Number(e.target.value) || 0)))}
              />
            </label>
          </div>
        </div>
      )}

      {/* Простая таблица по точкам */}
      {computedLocations.length > 0 ? (
        <div className="reports-drilldown-table-wrap">
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Точка</th>
                <th>Принесла (выручка)</th>
                <th>Аренда и прочее</th>
                <th>Зарплаты</th>
                <th>Расходы всего</th>
                <th>Итог (+ / −)</th>
              </tr>
            </thead>
            <tbody>
              {computedLocations.map(({ loc, revenue, directExpenses, netResult }) => {
                const isExpanded = expandedDeptId === loc.department_id;
                const isPlus = netResult >= 0;
                return (
                  <React.Fragment key={loc.department_id}>
                    <tr
                      onClick={() => setExpandedDeptId(isExpanded ? null : loc.department_id)}
                      style={{ cursor: 'pointer' }}
                    >
                      <td>
                        <strong>{loc.name}</strong>{' '}
                        <span className="reports-user-info">{isExpanded ? '▾' : '▸'}</span>
                      </td>
                      <td><MoneyAmount value={revenue} decimals={0} /></td>
                      <td><MoneyAmount value={loc.expenses.opex + loc.expenses.tax} decimals={0} /></td>
                      <td><MoneyAmount value={loc.expenses.payroll} decimals={0} /></td>
                      <td><strong><MoneyAmount value={directExpenses} decimals={0} /></strong></td>
                      <td style={{ color: isPlus ? '#047857' : '#b91c1c', fontWeight: 700 }}>
                        {netResult > 0 ? '+' : ''}
                        <MoneyAmount value={netResult} decimals={0} />
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td colSpan={6} style={{ background: 'var(--bg-secondary, #f8fafc)', padding: '10px 14px', fontSize: 13 }}>
                          <strong>Статьи расходов «{loc.name}»:</strong>{' '}
                          {loc.expenses.by_category.length === 0 ? (
                            <span className="reports-user-info">Расходы за период не заведены.</span>
                          ) : (
                            loc.expenses.by_category.map((c, i) => (
                              <span key={`${c.category_name}-${i}`} style={{ marginRight: 14 }}>
                                {c.category_name}: <b><MoneyAmount value={c.amount} decimals={0} /></b>
                              </span>
                            ))
                          )}
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
              {companyWideExp > 0 && (
                <tr>
                  <td>Общие расходы фирмы (на все точки)</td>
                  <td>—</td>
                  <td>—</td>
                  <td>—</td>
                  <td><strong><MoneyAmount value={companyWideExp} decimals={0} /></strong></td>
                  <td style={{ color: '#b91c1c' }}>−<MoneyAmount value={companyWideExp} decimals={0} /></td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="reports-drilldown-table-wrap">
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Точка</th>
                <th>Выручка</th>
                <th>Расходы</th>
                {includePayroll && <th>Зарплаты</th>}
                {includeCogs && <th>Материалы</th>}
                <th>Итог</th>
              </tr>
            </thead>
            <tbody>
              {fallbackSorted.map((row) => (
                <tr key={row.department_id}>
                  <td>{row.name}</td>
                  <td><MoneyAmount value={row.revenue} decimals={0} /></td>
                  <td><MoneyAmount value={row.expenses} decimals={0} /></td>
                  {includePayroll && <td><MoneyAmount value={row.payroll ?? 0} decimals={0} /></td>}
                  {includeCogs && <td><MoneyAmount value={row.cogs ?? 0} decimals={0} /></td>}
                  <td style={{ color: row.result >= 0 ? '#047857' : '#b91c1c', fontWeight: 700 }}>
                    <MoneyAmount value={row.result} decimals={0} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* КАЛЬКУЛЯТОР РЕШЕНИЯ ПО ТОЧКЕ */}
      {decisionCalc && selectedLoc && (
        <div
          style={{
            marginTop: 22,
            padding: 18,
            borderRadius: 14,
            border: '1px solid var(--border-color, #cbd5e1)',
            background: 'var(--bg-primary, #ffffff)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <h5 className="reports-metrics-title" style={{ fontSize: 16, marginBottom: 2 }}>
                Что выгоднее по точке: остаться, переехать или закрыть?
              </h5>
              <div className="reports-user-info">
                Расчёт по средним цифрам за {decisionCalc.monthsCount || 1} мес. — наглядно показывает, когда «сгорит» залог.
              </div>
            </div>
            <select
              className="reports-filter-input"
              style={{ minWidth: 200 }}
              value={effectiveDeptId ?? ''}
              onChange={(e) => setSelectedDeptId(Number(e.target.value))}
            >
              {locations.map((l) => (
                <option key={l.department_id} value={l.department_id}>{l.name}</option>
              ))}
            </select>
          </div>

          {/* Главный текстовый вердикт */}
          <div
            style={{
              marginTop: 14,
              padding: '14px 16px',
              borderRadius: 10,
              background: decisionCalc.currentMonthlyNet < 0 ? 'rgba(220, 53, 69, 0.08)' : 'rgba(16, 185, 129, 0.09)',
              border: `1px solid ${decisionCalc.currentMonthlyNet < 0 ? 'rgba(220, 53, 69, 0.35)' : 'rgba(16, 185, 129, 0.35)'}`,
              fontSize: 14,
              lineHeight: 1.5,
            }}
          >
            {decisionCalc.currentMonthlyNet < 0 ? (
              <>
                <b style={{ color: '#b91c1c' }}>Точка «{selectedLoc.name}» уходит в минус на{' '}
                <MoneyAmount value={Math.abs(decisionCalc.currentMonthlyNet)} decimals={0} /> каждый месяц.</b>
                <br />
                Залог <b><MoneyAmount value={depositAmount} decimals={0} /></b> полностью «сгорит» за{' '}
                <b>{decisionCalc.depositBurnMonths?.toFixed(1)} мес.</b> — оставаться дольше этого срока дороже, чем потерять залог сегодня.
                {decisionCalc.movePaybackMonths != null && (
                  <> Переезд на более дешёвую точку окупится за <b>{decisionCalc.movePaybackMonths.toFixed(1)} мес.</b></>
                )}
              </>
            ) : (
              <>
                <b style={{ color: '#047857' }}>Точка «{selectedLoc.name}» приносит в среднем +<MoneyAmount value={decisionCalc.currentMonthlyNet} decimals={0} /> в месяц.</b>{' '}
                Убедитесь, что в поле «Расходы в месяц» ниже учтены вся аренда и зарплаты.
              </>
            )}
          </div>

          {/* Поля ввода */}
          <div className="reports-thresholds__grid" style={{ marginTop: 14 }}>
            <label className="reports-thresholds__item">
              Расходы точки в месяц (в CRM: {Math.round(decisionCalc.crmMonthlyExp)})
              <input
                type="number"
                min={0}
                step={500}
                className="reports-filter-input"
                placeholder={String(Math.round(decisionCalc.crmMonthlyExp))}
                value={monthlyExpensesOverride}
                onChange={(e) => setMonthlyExpensesOverride(e.target.value)}
              />
            </label>
            <label className="reports-thresholds__item">
              Залог (если удержат при съезде)
              <input
                type="number"
                min={0}
                step={500}
                className="reports-filter-input"
                value={depositAmount}
                onChange={(e) => setDepositAmount(Math.max(0, Number(e.target.value) || 0))}
              />
            </label>
            <label className="reports-thresholds__item">
              Стоимость переезда (разово)
              <input
                type="number"
                min={0}
                step={250}
                className="reports-filter-input"
                value={moveCost}
                onChange={(e) => setMoveCost(Math.max(0, Number(e.target.value) || 0))}
              />
            </label>
            <label className="reports-thresholds__item">
              Расходы на новом месте / мес.
              <input
                type="number"
                min={0}
                step={500}
                className="reports-filter-input"
                value={newLocationMonthlyCost}
                onChange={(e) => setNewLocationMonthlyCost(Math.max(0, Number(e.target.value) || 0))}
              />
            </label>
            <label className="reports-thresholds__item">
              Сколько % клиентов сохранится
              <input
                type="number"
                min={0}
                max={150}
                step={10}
                className="reports-filter-input"
                value={retainedTrafficPct}
                onChange={(e) => setRetainedTrafficPct(Math.max(0, Math.min(150, Number(e.target.value) || 0)))}
              />
            </label>
          </div>

          {/* Сравнение 3 вариантов */}
          <div className="reports-drilldown-table-wrap" style={{ marginTop: 14 }}>
            <table className="reports-drilldown-table">
              <thead>
                <tr>
                  <th>Через сколько</th>
                  <th>Остаться здесь</th>
                  <th>Переехать сейчас (−залог)</th>
                  <th>Закрыть точку (−залог)</th>
                </tr>
              </thead>
              <tbody>
                {decisionCalc.horizons.map((h) => {
                  const best = Math.max(h.stay, h.move, h.close);
                  return (
                    <tr key={h.months}>
                      <td><strong>{h.months} мес.</strong></td>
                      <td style={{ color: h.stay >= 0 ? '#047857' : '#b91c1c', fontWeight: h.stay === best ? 700 : 400 }}>
                        <MoneyAmount value={h.stay} decimals={0} />
                        {h.stay === best && ' ★ выгоднее'}
                      </td>
                      <td style={{ color: h.move >= 0 ? '#047857' : '#b91c1c', fontWeight: h.move === best ? 700 : 400 }}>
                        <MoneyAmount value={h.move} decimals={0} />
                        {h.move === best && ' ★ выгоднее'}
                      </td>
                      <td style={{ color: h.close >= 0 ? '#047857' : '#b91c1c', fontWeight: h.close === best ? 700 : 400 }}>
                        <MoneyAmount value={h.close} decimals={0} />
                        {h.close === best && ' ★ выгоднее'}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};
