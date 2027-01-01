import React, { useMemo, useState } from 'react';
import { MoneyAmount } from '../../../components/ui';
import type { CompanyFinancialReportData } from '../types';

interface CompanyFinancialReportProps {
  data: CompanyFinancialReportData;
}

const MONTH_NAMES_RU: Record<string, string> = {
  '01': 'Январь',
  '02': 'Февраль',
  '03': 'Март',
  '04': 'Апрель',
  '05': 'Май',
  '06': 'Июнь',
  '07': 'Июль',
  '08': 'Август',
  '09': 'Сентябрь',
  '10': 'Октябрь',
  '11': 'Ноябрь',
  '12': 'Декабрь',
};

function formatMonthLabel(ym: string): string {
  const [y, m] = ym.split('-');
  return MONTH_NAMES_RU[m] ? `${MONTH_NAMES_RU[m]} ${y}` : ym;
}

export const CompanyFinancialReport: React.FC<CompanyFinancialReportProps> = ({ data }) => {
  const [includeWarehouseMaterials, setIncludeWarehouseMaterials] = useState(false);
  const [extraCogsPct, setExtraCogsPct] = useState(0);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [showFullYear, setShowFullYear] = useState(false);
  const [isExporting, setIsExporting] = useState(false);

  const { summary, previous_period, locations_summary, monthly_statement, annual_totals } = data;

  const adjusted = useMemo(() => {
    const rev = summary.revenue;
    const paid = summary.cashflow.paid_total;
    const warehouseCost = includeWarehouseMaterials ? summary.warehouse_materials_cost : 0;
    const extraCogs = extraCogsPct > 0 ? Math.round(rev * (extraCogsPct / 100) * 100) / 100 : 0;
    const totalOut = Math.round((summary.expenses.total + warehouseCost + extraCogs) * 100) / 100;
    const netProfit = Math.round((rev - totalOut) * 100) / 100;
    const cashFlowNet = Math.round((paid - totalOut) * 100) / 100;
    const marginPct = rev > 0 ? (netProfit / rev) * 100 : null;

    let verdict: 'profit' | 'breakeven' | 'loss' = 'breakeven';
    if (netProfit > 100 && (marginPct == null || marginPct >= 2)) verdict = 'profit';
    else if (netProfit < -100 || (marginPct != null && marginPct <= -2)) verdict = 'loss';

    const fixedCosts = summary.breakeven.fixed_costs;
    const variableCosts = summary.breakeven.variable_costs + warehouseCost + extraCogs;
    const variableRatio = rev > 0 ? Math.min(0.99, Math.max(0, variableCosts / rev)) : 0;
    const breakevenRevenue = fixedCosts > 0 && variableRatio < 0.99 ? fixedCosts / (1 - variableRatio) : fixedCosts === 0 ? 0 : null;

    let cumProfit = 0;
    const monthly = monthly_statement.map((m) => {
      const mWarehouse = includeWarehouseMaterials ? m.warehouse_materials : 0;
      const mExtra = extraCogsPct > 0 ? Math.round(m.revenue * (extraCogsPct / 100) * 100) / 100 : 0;
      const mTotalOut = Math.round((m.expenses_total + mWarehouse + mExtra) * 100) / 100;
      const mProfit = Math.round((m.revenue - mTotalOut) * 100) / 100;
      const mCash = Math.round((m.paid - mTotalOut) * 100) / 100;
      cumProfit = Math.round((cumProfit + mProfit) * 100) / 100;
      return {
        ...m,
        adjusted_expenses: mTotalOut,
        adjusted_profit: mProfit,
        adjusted_cash_flow: mCash,
        adjusted_margin_pct: m.revenue > 0 ? (mProfit / m.revenue) * 100 : null,
        adjusted_cumulative: cumProfit,
      };
    });

    const annualTotalOut = monthly.reduce((s, m) => s + m.adjusted_expenses, 0);
    const annualProfit = Math.round((annual_totals.revenue - annualTotalOut) * 100) / 100;
    const profitableMonths = monthly.filter((m) => m.adjusted_profit > 0).length;
    const lossMonths = monthly.filter((m) => m.adjusted_profit < 0).length;

    const materialsTotal = Math.round((summary.expenses.cogs + warehouseCost + extraCogs) * 100) / 100;
    const expenseBars = [
      { label: 'Зарплаты сотрудникам', amount: summary.expenses.payroll, color: '#3b82f6' },
      { label: 'Аренда, коммуналка и прочее', amount: summary.expenses.opex, color: '#6366f1' },
      { label: 'Налоги', amount: summary.expenses.tax, color: '#f59e0b' },
      { label: 'Материалы и себестоимость', amount: materialsTotal, color: '#8b5cf6' },
    ]
      .filter((b) => b.amount > 0)
      .sort((a, b) => b.amount - a.amount)
      .map((b) => ({
        ...b,
        pct: totalOut > 0 ? (b.amount / totalOut) * 100 : 0,
      }));

    return {
      warehouseCost,
      extraCogs,
      materialsTotal,
      totalOut,
      netProfit,
      cashFlowNet,
      marginPct,
      verdict,
      breakevenRevenue,
      monthly,
      annualTotalOut,
      annualProfit,
      profitableMonths,
      lossMonths,
      expenseBars,
    };
  }, [summary, monthly_statement, annual_totals, includeWarehouseMaterials, extraCogsPct]);

  const verdictMeta =
    adjusted.verdict === 'profit'
      ? {
          bg: 'rgba(16, 185, 129, 0.09)',
          border: 'rgba(16, 185, 129, 0.4)',
          color: '#047857',
          title: 'Фирма работает в плюс',
        }
      : adjusted.verdict === 'loss'
        ? {
            bg: 'rgba(220, 53, 69, 0.08)',
            border: 'rgba(220, 53, 69, 0.4)',
            color: '#b91c1c',
            title: 'Фирма работает в минус',
          }
        : {
            bg: 'rgba(245, 158, 11, 0.10)',
            border: 'rgba(245, 158, 11, 0.4)',
            color: '#b45309',
            title: 'Фирма около нуля',
          };

  const visibleMonths = showFullYear
    ? [...adjusted.monthly].reverse()
    : [...adjusted.monthly].slice(-6).reverse();

  const handleExportReportXlsx = async () => {
    setIsExporting(true);
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.utils.book_new();

      const summarySheet = [
        { Показатель: 'Период', Значение: `${data.period.date_from} — ${data.period.date_to}` },
        { Показатель: 'Результат', Значение: verdictMeta.title },
        { Показатель: 'Выручка (заказы за период)', Значение: summary.revenue },
        { Показатель: 'Фактически оплачено клиентами', Значение: summary.cashflow.paid_total },
        { Показатель: 'Недооплачено клиентами (долги)', Значение: summary.cashflow.debt },
        { Показатель: 'Расходы всего', Значение: adjusted.totalOut },
        { Показатель: 'в т.ч. Зарплаты', Значение: summary.expenses.payroll },
        { Показатель: 'в т.ч. Аренда и прочее', Значение: summary.expenses.opex },
        { Показатель: 'в т.ч. Налоги', Значение: summary.expenses.tax },
        { Показатель: 'в т.ч. Материалы', Значение: adjusted.materialsTotal },
        { Показатель: 'Прибыль / Убыток', Значение: adjusted.netProfit },
        { Показатель: 'Рентабельность, %', Значение: adjusted.marginPct != null ? Number(adjusted.marginPct.toFixed(1)) : '-' },
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summarySheet), 'Итоги фирмы');

      const monthlySheet = adjusted.monthly.map((m) => ({
        Месяц: formatMonthLabel(m.month),
        Заказов: m.orders,
        Выручка: m.revenue,
        Расходы: m.adjusted_expenses,
        'Прибыль / Убыток': m.adjusted_profit,
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(monthlySheet), 'По месяцам');

      if (locations_summary.length > 0) {
        const locSheet = locations_summary.map((l) => ({
          Точка: l.name,
          'Принесла (свой трафик + онлайн)': l.revenue_sales_point,
          Расходы: l.expenses,
          'Итог точки': l.result_sales_point,
        }));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(locSheet), 'По точкам');
      }

      XLSX.writeFile(wb, `otchet-firmy-${data.period.date_from}_${data.period.date_to}.xlsx`);
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="reports-metrics" style={{ marginBottom: '20px' }}>
      {/* Шапка отчёта */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 16 }}>
        <div>
          <h4 className="reports-metrics-title" style={{ marginBottom: 2, fontSize: 18 }}>
            Итоги работы фирмы
          </h4>
          <div className="reports-user-info">
            Период: <b>{data.period.date_from}</b> — <b>{data.period.date_to}</b>
          </div>
        </div>
        <button
          type="button"
          className="reports-action-btn reports-export-btn"
          onClick={handleExportReportXlsx}
          disabled={isExporting}
        >
          {isExporting ? 'Готовим файл...' : 'Скачать в Excel'}
        </button>
      </div>

      {/* БЛОК 1: ГЛАВНЫЙ ОТВЕТ В 1 ВЗГЛЯД — простая формула Выручка − Расходы = Итог */}
      <div
        style={{
          padding: '20px 22px',
          borderRadius: 14,
          background: verdictMeta.bg,
          border: `1.5px solid ${verdictMeta.border}`,
          marginBottom: 20,
        }}
      >
        <div style={{ fontSize: 13, fontWeight: 700, textTransform: 'uppercase', letterSpacing: '0.04em', color: verdictMeta.color }}>
          {verdictMeta.title}
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))',
            gap: 16,
            marginTop: 14,
            alignItems: 'center',
          }}
        >
          <div style={{ background: 'var(--bg-primary, #fff)', padding: '14px 16px', borderRadius: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)' }}>1. Заработали (выручка)</div>
            <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>
              <MoneyAmount value={summary.revenue} decimals={0} />
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)', marginTop: 2 }}>
              {summary.orders_count} заказов
            </div>
          </div>

          <div style={{ background: 'var(--bg-primary, #fff)', padding: '14px 16px', borderRadius: 10 }}>
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)' }}>2. Потратили (все расходы)</div>
            <div style={{ fontSize: 24, fontWeight: 700, marginTop: 4, color: '#b91c1c' }}>
              −<MoneyAmount value={adjusted.totalOut} decimals={0} />
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)', marginTop: 2 }}>
              аренда, зарплаты, налоги{adjusted.materialsTotal > 0 ? ', материалы' : ''}
            </div>
          </div>

          <div
            style={{
              background: 'var(--bg-primary, #fff)',
              padding: '14px 16px',
              borderRadius: 10,
              border: `1.5px solid ${verdictMeta.border}`,
            }}
          >
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)' }}>3. Итог (прибыль / убыток)</div>
            <div style={{ fontSize: 26, fontWeight: 800, marginTop: 4, color: verdictMeta.color }}>
              {adjusted.netProfit > 0 ? '+' : ''}
              <MoneyAmount value={adjusted.netProfit} decimals={0} />
            </div>
            <div style={{ fontSize: 12, color: 'var(--text-secondary, #64748b)', marginTop: 2 }}>
              {adjusted.marginPct != null ? `Рентабельность ${adjusted.marginPct.toFixed(1)}%` : 'Нет выручки за период'}
            </div>
          </div>
        </div>

        <div style={{ marginTop: 14, fontSize: 13, color: 'var(--text-primary, #1e293b)', display: 'flex', flexWrap: 'wrap', gap: 18 }}>
          <span>
            Фактически получено денег от клиентов: <b><MoneyAmount value={summary.cashflow.paid_total} decimals={0} /></b>
          </span>
          {summary.cashflow.debt > 0 && (
            <span style={{ color: '#b45309' }}>
              Клиенты ещё должны: <b><MoneyAmount value={summary.cashflow.debt} decimals={0} /></b>
            </span>
          )}
          {adjusted.breakevenRevenue != null && adjusted.breakevenRevenue > 0 && (
            <span>
              Чтобы выходить в ноль, нужно выручки от <b><MoneyAmount value={adjusted.breakevenRevenue} decimals={0} /></b>
            </span>
          )}
        </div>
      </div>

      {/* БЛОК 2: ДВЕ ПРОСТЫЕ КАРТОЧКИ — "Куда ушли деньги" и "Какие точки в плюсе / минусе" */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(320px, 1fr))', gap: 18, marginBottom: 20 }}>
        {/* Куда ушли деньги */}
        <div
          style={{
            padding: 16,
            borderRadius: 12,
            border: '1px solid var(--border-color, #e2e8f0)',
            background: 'var(--bg-primary, #fff)',
          }}
        >
          <h5 className="reports-metrics-title" style={{ fontSize: 15, marginBottom: 12 }}>
            Куда ушли деньги
          </h5>
          {adjusted.expenseBars.length === 0 ? (
            <div className="reports-user-info">За этот период расходы не заведены.</div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              {adjusted.expenseBars.map((bar) => (
                <div key={bar.label}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 13, marginBottom: 4 }}>
                    <span>{bar.label}</span>
                    <span>
                      <b><MoneyAmount value={bar.amount} decimals={0} /></b>{' '}
                      <span className="reports-user-info">({bar.pct.toFixed(0)}%)</span>
                    </span>
                  </div>
                  <div style={{ height: 8, borderRadius: 6, background: 'var(--bg-secondary, #f1f5f9)', overflow: 'hidden' }}>
                    <div
                      style={{
                        width: `${Math.max(2, Math.min(100, bar.pct))}%`,
                        height: '100%',
                        background: bar.color,
                        borderRadius: 6,
                      }}
                    />
                  </div>
                </div>
              ))}
            </div>
          )}
          {summary.expenses.company_wide_total > 0 && (
            <div className="reports-user-info" style={{ marginTop: 12, fontSize: 12 }}>
              Из них общие расходы фирмы (без привязки к точке): <b><MoneyAmount value={summary.expenses.company_wide_total} decimals={0} /></b>
            </div>
          )}
        </div>

        {/* Какие точки в плюсе, какие в минусе */}
        <div
          style={{
            padding: 16,
            borderRadius: 12,
            border: '1px solid var(--border-color, #e2e8f0)',
            background: 'var(--bg-primary, #fff)',
          }}
        >
          <h5 className="reports-metrics-title" style={{ fontSize: 15, marginBottom: 4 }}>
            Результат по точкам
          </h5>
          <div className="reports-user-info" style={{ marginBottom: 10, fontSize: 12 }}>
            Считаем только то, что приносит сама точка (свои клиенты + онлайн-выдача), без заказов, переданных с другой точки.
          </div>
          <div className="reports-drilldown-table-wrap">
            <table className="reports-drilldown-table">
              <thead>
                <tr>
                  <th>Точка</th>
                  <th>Принесла</th>
                  <th>Расходы</th>
                  <th>Итог</th>
                </tr>
              </thead>
              <tbody>
                {locations_summary.map((l) => {
                  const isPlus = l.result_sales_point >= 0;
                  return (
                    <tr key={l.department_id}>
                      <td><strong>{l.name}</strong></td>
                      <td><MoneyAmount value={l.revenue_sales_point} decimals={0} /></td>
                      <td><MoneyAmount value={l.expenses} decimals={0} /></td>
                      <td>
                        <span
                          style={{
                            display: 'inline-block',
                            padding: '2px 8px',
                            borderRadius: 6,
                            fontWeight: 700,
                            fontSize: 13,
                            color: isPlus ? '#047857' : '#b91c1c',
                            background: isPlus ? 'rgba(16, 185, 129, 0.12)' : 'rgba(220, 53, 69, 0.10)',
                          }}
                        >
                          {l.result_sales_point > 0 ? '+' : ''}
                          <MoneyAmount value={l.result_sales_point} decimals={0} />
                        </span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* БЛОК 3: КАК ДЕЛА ПО МЕСЯЦАМ (всего 4 понятных столбца) */}
      <div
        style={{
          padding: 16,
          borderRadius: 12,
          border: '1px solid var(--border-color, #e2e8f0)',
          background: 'var(--bg-primary, #fff)',
          marginBottom: 16,
        }}
      >
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 10 }}>
          <div>
            <h5 className="reports-metrics-title" style={{ fontSize: 15, marginBottom: 2 }}>
              Динамика по месяцам
            </h5>
            <div className="reports-user-info" style={{ fontSize: 12 }}>
              За последние {annual_totals.months_count} мес.: в плюсе{' '}
              <b style={{ color: '#047857' }}>{adjusted.profitableMonths} мес.</b>, в минусе{' '}
              <b style={{ color: '#b91c1c' }}>{adjusted.lossMonths} мес.</b> · общий итог за год:{' '}
              <b style={{ color: adjusted.annualProfit >= 0 ? '#047857' : '#b91c1c' }}>
                {adjusted.annualProfit > 0 ? '+' : ''}
                <MoneyAmount value={adjusted.annualProfit} decimals={0} />
              </b>
            </div>
          </div>
          {adjusted.monthly.length > 6 && (
            <button
              type="button"
              className="reports-filter-reset"
              onClick={() => setShowFullYear((v) => !v)}
            >
              {showFullYear ? 'Показать последние 6 мес.' : `Показать все ${adjusted.monthly.length} мес.`}
            </button>
          )}
        </div>

        <div className="reports-drilldown-table-wrap">
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Месяц</th>
                <th>Заработали</th>
                <th>Потратили</th>
                <th>Итог (+ / −)</th>
              </tr>
            </thead>
            <tbody>
              {visibleMonths.map((m) => {
                const isPlus = m.adjusted_profit >= 0;
                return (
                  <tr key={m.month}>
                    <td><strong>{formatMonthLabel(m.month)}</strong></td>
                    <td><MoneyAmount value={m.revenue} decimals={0} /></td>
                    <td><MoneyAmount value={m.adjusted_expenses} decimals={0} /></td>
                    <td style={{ color: isPlus ? '#047857' : '#b91c1c', fontWeight: 700 }}>
                      {m.adjusted_profit > 0 ? '+' : ''}
                      <MoneyAmount value={m.adjusted_profit} decimals={0} />
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>

      {/* БЛОК 4 (СВЁРНУТЫЙ ПО УМОЛЧАНИЮ): ПОДРОБНЫЙ РАЗБОР И НАСТРОЙКИ */}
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
          onClick={() => setShowAdvanced((v) => !v)}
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
          <span>{showAdvanced ? '▾' : '▸'}</span>
          <span>Подробный разбор (статьи расходов, способы оплаты, сравнение с прошлым периодом, настройка себестоимости)</span>
        </button>

        {showAdvanced && (
          <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 16, alignItems: 'center' }}>
              <label className="reports-auto-refresh__toggle" style={{ fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={includeWarehouseMaterials}
                  onChange={(e) => setIncludeWarehouseMaterials(e.target.checked)}
                />
                Вычесть списания материалов со склада (
                <MoneyAmount value={summary.warehouse_materials_cost} decimals={0} />)
              </label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
                Доп. себестоимость материалов (% от выручки):
                <input
                  type="number"
                  min={0}
                  max={80}
                  step={5}
                  className="reports-filter-input"
                  style={{ width: 72 }}
                  value={extraCogsPct}
                  onChange={(e) => setExtraCogsPct(Math.max(0, Math.min(80, Number(e.target.value) || 0)))}
                />
              </label>
            </div>

            <div className="reports-user-info" style={{ fontSize: 13 }}>
              <b>Сравнение с прошлым периодом ({previous_period.date_from} — {previous_period.date_to}):</b>{' '}
              выручка{' '}
              <b>
                {previous_period.revenue_delta_pct != null
                  ? `${previous_period.revenue_delta_pct >= 0 ? '+' : ''}${previous_period.revenue_delta_pct.toFixed(1)}%`
                  : '—'}
              </b>
              , расходы{' '}
              <b>
                {previous_period.expenses_delta_pct != null
                  ? `${previous_period.expenses_delta_pct >= 0 ? '+' : ''}${previous_period.expenses_delta_pct.toFixed(1)}%`
                  : '—'}
              </b>
              , прибыль{' '}
              <b>
                {previous_period.profit_delta_amount >= 0 ? '+' : ''}
                <MoneyAmount value={previous_period.profit_delta_amount} decimals={0} />
              </b>
              .
              <br />
              <b>Откуда пришли оплаты:</b> нал/терминал — <MoneyAmount value={summary.cashflow.cash} decimals={0} />, онлайн —{' '}
              <MoneyAmount value={summary.cashflow.online} decimals={0} />, безнал/счёт —{' '}
              <MoneyAmount value={summary.cashflow.invoice} decimals={0} />.
            </div>

            {summary.expenses.by_category.length > 0 && (
              <div className="reports-drilldown-table-wrap">
                <table className="reports-drilldown-table">
                  <thead>
                    <tr>
                      <th>Статья расхода</th>
                      <th>Сумма</th>
                      <th>Доля</th>
                    </tr>
                  </thead>
                  <tbody>
                    {summary.expenses.by_category.map((c, idx) => (
                      <tr key={`${c.category_name}-${idx}`}>
                        <td>{c.category_name}</td>
                        <td><MoneyAmount value={c.amount} decimals={0} /></td>
                        <td>{c.share_pct.toFixed(1)}%</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};
