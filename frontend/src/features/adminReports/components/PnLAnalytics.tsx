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

  // Параметры калькулятора решения «Остаться / переехать / закрыть»
  const locations = profitability?.locations ?? [];
  const defaultTargetDeptId = useMemo(() => {
    if (locations.length === 0) return null;
    // По умолчанию выбираем точку с наименьшим P&L (обычно проблемную точку)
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
    // Сбрасываем ручную правку расходов при переключении точки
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
      const marginPct = revenue > 0 ? (netResult / revenue) * 100 : null;
      return {
        loc,
        revenue,
        estimatedCogs,
        grossProfit,
        directExpenses,
        netResult,
        marginPct,
      };
    });
  }, [locations, model, onlineAttributionPct, cogsFactor]);

  // Расчёт для калькулятора решения по выбранной точке
  const decisionCalc = useMemo(() => {
    if (!selectedLoc) return null;
    const avgRev = computeAvgMonthlyAttributedRevenue(selectedLoc, model, onlineAttributionPct);
    const avgGrossProfit = avgRev * (1 - cogsFactor);
    const crmMonthlyExp = selectedLoc.avg_monthly.expenses;
    const parsedOverride = monthlyExpensesOverride.trim() === '' ? null : Number(monthlyExpensesOverride);
    const currentMonthlyExp = parsedOverride != null && Number.isFinite(parsedOverride) && parsedOverride >= 0
      ? parsedOverride
      : crmMonthlyExp;

    // Текущий ежемесячный результат точки
    const currentMonthlyNet = avgGrossProfit - currentMonthlyExp;

    // Сценарий «Переехать сейчас (потерять залог)»
    const retainFactor = Math.max(0, Math.min(100, retainedTrafficPct)) / 100;
    const newLocGrossProfit = avgGrossProfit * retainFactor;
    const newLocMonthlyNet = newLocGrossProfit - newLocationMonthlyCost;
    const upfrontMoveLoss = depositAmount + moveCost;
    const monthlyImprovementMove = newLocMonthlyNet - currentMonthlyNet;

    // Сценарий «Закрыть точку, перенести оборудование на другую точку (0 аренды/ФОТ этой точки)»
    // Локальный трафик (X1+X2) теряется, онлайн Z частично переходит (100 - onlineAttributionPct уже учтён),
    // поток Y переносится вместе с оборудованием на основную точку — т.е. чистый эффект закрытия = убираем текущий убыток/прибыль точки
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
      avgRev,
      avgGrossProfit,
      crmMonthlyExp,
      currentMonthlyExp,
      currentMonthlyNet,
      newLocMonthlyNet,
      monthlyImprovementMove,
      monthlyImprovementClose,
      upfrontMoveLoss,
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
  const totalRevenue = profitability?.totals.revenue ?? data?.totals.revenue ?? 0;
  const totalExpenses = profitability?.totals.expenses_total ?? data?.totals.expenses_total ?? data?.totals.expenses ?? 0;
  const totalEstimatedCogs = totalRevenue * cogsFactor;
  const totalResult = totalRevenue - totalEstimatedCogs - totalExpenses;

  return (
    <div className="reports-metrics" style={{ marginBottom: '20px' }}>
      <h4 className="reports-metrics-title">P&L и рентабельность точек</h4>

      {/* Сводные KPI компании */}
      <div className="reports-metrics-grid">
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={totalRevenue} decimals={0} />
          </div>
          <div className="reports-metric-label">Выручка компании</div>
        </div>
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={totalExpenses} decimals={0} />
          </div>
          <div className="reports-metric-label">
            Расходы всего (точки + общие)
          </div>
        </div>
        {profitability && (
          <div className="reports-metric">
            <div className="reports-metric-value">
              <MoneyAmount value={profitability.totals.payroll_total} decimals={0} />
            </div>
            <div className="reports-metric-label">В т.ч. ФОТ (зарплаты)</div>
          </div>
        )}
        <div className="reports-metric">
          <div
            className="reports-metric-value"
            style={{ color: totalResult >= 0 ? 'var(--accent-primary)' : '#dc3545' }}
          >
            <MoneyAmount value={totalResult} decimals={0} />
          </div>
          <div className="reports-metric-label">
            Чистый результат{extraCogsPct > 0 ? ` (с COGS ${extraCogsPct}%)` : ''}
          </div>
        </div>
      </div>

      {/* Интерактивные параметры модели оценки */}
      {locations.length > 0 && (
        <div
          style={{
            marginTop: 16,
            padding: 14,
            borderRadius: 10,
            border: '1px solid var(--border-color, #e2e8f0)',
            background: 'var(--bg-secondary, #f8fafc)',
          }}
        >
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'flex-end' }}>
            <label className="reports-thresholds__item" style={{ minWidth: 260 }}>
              Модель оценки выручки точки
              <select
                className="reports-filter-input"
                value={model}
                onChange={(e) => setModel(e.target.value as AttributionModel)}
              >
                <option value="sales_point">Как точка продаж (X1 + X2 + доля Z) — оценка адреса</option>
                <option value="production">Полная загрузка площадки (X1 + Y + доля Z) — с подрядом</option>
                <option value="split_50_50">Сплит 50/50 по переданным (X1 + 50% X2 + 50% Y + доля Z)</option>
              </select>
            </label>
            <label className="reports-thresholds__item" style={{ minWidth: 190 }}>
              Доп. себестоимость материалов (%)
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
              Доля онлайна (Z), зависящая от точки (%)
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
          <div className="reports-user-info" style={{ marginTop: 8 }}>
            {model === 'sales_point' && (
              <>Учитывается только то, что приносит сам адрес: свои входящие (X1), заказы, принятые здесь и отданные на другую точку (X2), и выбранная доля онлайн-самовывоза (Z). Переданные сюда заказы с другой точки (Y) исключены, т.к. они привязаны к оборудованию.</>
            )}
            {model === 'production' && (
              <>Учитывается вся выручка, которая исполняется/выдаётся на площадке (X1 + Y + Z). Показывает, окупает ли точка себя хотя бы как производственный цех.</>
            )}
            {model === 'split_50_50' && (
              <>Переданные между точками заказы (X2 и Y) делятся 50/50 между точкой, принявшей заказ, и точкой, выполнившей его.</>
            )}
          </div>
        </div>
      )}

      {/* Основная таблица P&L по точкам */}
      {computedLocations.length > 0 ? (
        <div className="reports-drilldown-table-wrap" style={{ marginTop: 16 }}>
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Точка</th>
                <th>Выручка по модели</th>
                {extraCogsPct > 0 && <th>Валовая прибыль</th>}
                <th>ОПEX / аренда</th>
                <th>ФОТ</th>
                <th>Налоги</th>
                <th>Расходы итого</th>
                <th>Результат (P&L)</th>
                <th>Маржа</th>
              </tr>
            </thead>
            <tbody>
              {computedLocations.map(({ loc, revenue, grossProfit, directExpenses, netResult, marginPct }) => {
                const isExpanded = expandedDeptId === loc.department_id;
                return (
                  <React.Fragment key={loc.department_id}>
                    <tr
                      onClick={() => setExpandedDeptId(isExpanded ? null : loc.department_id)}
                      style={{ cursor: 'pointer' }}
                      title="Нажмите, чтобы раскрыть категории расходов точки"
                    >
                      <td>
                        <strong>{loc.name}</strong>{' '}
                        <span className="reports-user-info">{isExpanded ? '▾' : '▸'}</span>
                      </td>
                      <td><MoneyAmount value={revenue} decimals={0} /></td>
                      {extraCogsPct > 0 && <td><MoneyAmount value={grossProfit} decimals={0} /></td>}
                      <td><MoneyAmount value={loc.expenses.opex} decimals={0} /></td>
                      <td><MoneyAmount value={loc.expenses.payroll} decimals={0} /></td>
                      <td><MoneyAmount value={loc.expenses.tax} decimals={0} /></td>
                      <td><strong><MoneyAmount value={directExpenses} decimals={0} /></strong></td>
                      <td
                        style={{
                          color: netResult >= 0 ? 'var(--accent-primary)' : '#dc3545',
                          fontWeight: 700,
                        }}
                      >
                        <MoneyAmount value={netResult} decimals={0} />
                      </td>
                      <td style={{ color: netResult >= 0 ? undefined : '#dc3545' }}>
                        {marginPct != null ? `${marginPct.toFixed(1)}%` : '—'}
                      </td>
                    </tr>
                    {isExpanded && (
                      <tr>
                        <td colSpan={extraCogsPct > 0 ? 9 : 8} style={{ background: 'var(--bg-secondary, #f8fafc)', padding: '10px 14px' }}>
                          <div style={{ fontSize: 13 }}>
                            <strong>Детализация расходов «{loc.name}»:</strong>{' '}
                            {loc.expenses.by_category.length === 0 ? (
                              <span className="reports-user-info">Нет заведённых расходов за выбранный период (проверьте раздел «Расходы»).</span>
                            ) : (
                              <span>
                                {loc.expenses.by_category.map((c, i) => (
                                  <span key={`${c.category_name}-${i}`} style={{ marginRight: 14 }}>
                                    {c.category_name}: <b><MoneyAmount value={c.amount} decimals={0} /></b>
                                  </span>
                                ))}
                              </span>
                            )}
                          </div>
                        </td>
                      </tr>
                    )}
                  </React.Fragment>
                );
              })}
              {companyWideExp > 0 && (
                <tr>
                  <td>Общефирменные расходы (без привязки к точке)</td>
                  <td>—</td>
                  {extraCogsPct > 0 && <td>—</td>}
                  <td><MoneyAmount value={profitability?.company_wide_expenses.opex ?? 0} decimals={0} /></td>
                  <td><MoneyAmount value={profitability?.company_wide_expenses.payroll ?? 0} decimals={0} /></td>
                  <td><MoneyAmount value={profitability?.company_wide_expenses.tax ?? 0} decimals={0} /></td>
                  <td><strong><MoneyAmount value={companyWideExp} decimals={0} /></strong></td>
                  <td style={{ color: '#dc3545' }}>−<MoneyAmount value={companyWideExp} decimals={0} /></td>
                  <td>—</td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      ) : (
        /* Fallback на классическую таблицу */
        <div className="reports-drilldown-table-wrap" style={{ marginTop: 16 }}>
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Точка</th>
                <th>Выручка</th>
                <th>Расходы</th>
                {includePayroll && <th>ФОТ</th>}
                {includeCogs && <th>Себестоимость</th>}
                <th>Результат</th>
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
                  <td style={{ color: row.result >= 0 ? undefined : '#dc3545' }}>
                    <MoneyAmount value={row.result} decimals={0} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Калькулятор решения: Остаться vs Переехать (залог) vs Закрыть */}
      {decisionCalc && selectedLoc && (
        <div
          style={{
            marginTop: 22,
            padding: 16,
            borderRadius: 12,
            border: '1px solid var(--border-color, #cbd5e1)',
            background: 'var(--bg-primary, #ffffff)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <h5 className="reports-metrics-title" style={{ fontSize: 15, marginBottom: 4 }}>
                Калькулятор решения: оставаться, переезжать (потерять залог) или закрывать точку
              </h5>
              <div className="reports-user-info">
                База расчёта — среднемесячные данные CRM за {decisionCalc.monthsCount || 1} активн. мес. (можно скорректировать расходы вручную, если не всё заведено в «Расходы»).
              </div>
            </div>
            <label className="reports-thresholds__item" style={{ minWidth: 200 }}>
              Анализируемая точка
              <select
                className="reports-filter-input"
                value={effectiveDeptId ?? ''}
                onChange={(e) => setSelectedDeptId(Number(e.target.value))}
              >
                {locations.map((l) => (
                  <option key={l.department_id} value={l.department_id}>{l.name}</option>
                ))}
              </select>
            </label>
          </div>

          <div className="reports-thresholds__grid" style={{ marginTop: 14 }}>
            <label className="reports-thresholds__item">
              Расходы точки / мес. (CRM: {Math.round(decisionCalc.crmMonthlyExp)})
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
              Залог арендодателя (риск потери)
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
              Разовые затраты на переезд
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
              Ожидаемые расходы на новом месте / мес.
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
              Сохранение трафика на новом месте (%)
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

          {/* Ключевые показатели и вердикт */}
          <div className="reports-metrics-grid" style={{ marginTop: 14 }}>
            <div className="reports-metric">
              <div className="reports-metric-value">
                <MoneyAmount value={decisionCalc.avgGrossProfit} decimals={0} />
              </div>
              <div className="reports-metric-label">Среднемес. валовая прибыль точки</div>
            </div>
            <div className="reports-metric">
              <div
                className="reports-metric-value"
                style={{ color: decisionCalc.currentMonthlyNet >= 0 ? 'var(--accent-primary)' : '#dc3545' }}
              >
                <MoneyAmount value={decisionCalc.currentMonthlyNet} decimals={0} />
              </div>
              <div className="reports-metric-label">Текущий чистый результат / мес.</div>
            </div>
            <div className="reports-metric">
              <div
                className="reports-metric-value"
                style={{ color: decisionCalc.depositBurnMonths != null ? '#dc3545' : 'var(--accent-primary)' }}
              >
                {decisionCalc.depositBurnMonths != null
                  ? `${decisionCalc.depositBurnMonths.toFixed(1)} мес.`
                  : 'Не сгорает'}
              </div>
              <div className="reports-metric-label">За сколько «сгорит» залог при текущем убытке</div>
            </div>
            <div className="reports-metric">
              <div className="reports-metric-value">
                {decisionCalc.movePaybackMonths != null
                  ? `${decisionCalc.movePaybackMonths.toFixed(1)} мес.`
                  : 'Не окупается'}
              </div>
              <div className="reports-metric-label">Окупаемость переезда (залог + переезд)</div>
            </div>
          </div>

          {/* Текстовый вывод */}
          <div
            style={{
              marginTop: 12,
              padding: '10px 14px',
              borderRadius: 8,
              background:
                decisionCalc.currentMonthlyNet < 0
                  ? 'rgba(220, 53, 69, 0.08)'
                  : 'rgba(16, 185, 129, 0.08)',
              border: `1px solid ${decisionCalc.currentMonthlyNet < 0 ? 'rgba(220, 53, 69, 0.3)' : 'rgba(16, 185, 129, 0.3)'}`,
              fontSize: 13,
            }}
          >
            {decisionCalc.currentMonthlyNet < 0 ? (
              <>
                <strong>Вывод по «{selectedLoc.name}»:</strong> точка генерит убыток{' '}
                <b><MoneyAmount value={Math.abs(decisionCalc.currentMonthlyNet)} decimals={0} />/мес.</b>{' '}
                Залог <b><MoneyAmount value={depositAmount} decimals={0} /></b> полностью «проестся» за{' '}
                <b>{decisionCalc.depositBurnMonths?.toFixed(1)} мес.</b> — сидеть дольше этого срока финансово дороже, чем потерять залог сейчас.
                {decisionCalc.closePaybackMonths != null && (
                  <> Закрытие точки с переносом оборудования окупит потерю залога и переезд за <b>{decisionCalc.closePaybackMonths.toFixed(1)} мес.</b></>
                )}
                {decisionCalc.movePaybackMonths != null && (
                  <> Переезд на более дешёвую площадку окупится за <b>{decisionCalc.movePaybackMonths.toFixed(1)} мес.</b></>
                )}
              </>
            ) : (
              <>
                <strong>Вывод по «{selectedLoc.name}»:</strong> по выбранной модели точка работает в плюс{' '}
                <b>+<MoneyAmount value={decisionCalc.currentMonthlyNet} decimals={0} />/мес.</b>{' '}
                Проверьте, учтены ли все расходы (аренда + ФОТ) и % себестоимости материалов выше.
              </>
            )}
          </div>

          {/* Таблица сравнения 3 сценариев на 3 / 6 / 12 месяцев */}
          <div className="reports-drilldown-table-wrap" style={{ marginTop: 14 }}>
            <table className="reports-drilldown-table">
              <thead>
                <tr>
                  <th>Горизонт</th>
                  <th>Сценарий 1: Остаться на точке</th>
                  <th>Сценарий 2: Переехать сейчас (−залог −переезд)</th>
                  <th>Сценарий 3: Закрыть, перенести оборудование</th>
                </tr>
              </thead>
              <tbody>
                {decisionCalc.horizons.map((h) => {
                  const best = Math.max(h.stay, h.move, h.close);
                  return (
                    <tr key={h.months}>
                      <td><strong>{h.months} мес.</strong></td>
                      <td style={{ color: h.stay >= 0 ? 'var(--accent-primary)' : '#dc3545', fontWeight: h.stay === best ? 700 : 400 }}>
                        <MoneyAmount value={h.stay} decimals={0} />
                        {h.stay === best && ' ★'}
                      </td>
                      <td style={{ color: h.move >= 0 ? 'var(--accent-primary)' : '#dc3545', fontWeight: h.move === best ? 700 : 400 }}>
                        <MoneyAmount value={h.move} decimals={0} />
                        {h.move === best && ' ★'}
                      </td>
                      <td style={{ color: h.close >= 0 ? 'var(--accent-primary)' : '#dc3545', fontWeight: h.close === best ? 700 : 400 }}>
                        <MoneyAmount value={h.close} decimals={0} />
                        {h.close === best && ' ★'}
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
