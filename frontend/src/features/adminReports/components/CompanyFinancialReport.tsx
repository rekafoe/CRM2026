import React, { useMemo, useState } from 'react';
import { MoneyAmount } from '../../../components/ui';
import type { CompanyFinancialReportData } from '../types';

interface CompanyFinancialReportProps {
  data: CompanyFinancialReportData;
}

export const CompanyFinancialReport: React.FC<CompanyFinancialReportProps> = ({ data }) => {
  const [includeWarehouseMaterials, setIncludeWarehouseMaterials] = useState(false);
  const [extraCogsPct, setExtraCogsPct] = useState(0);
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
    const safetyMargin = breakevenRevenue != null ? rev - breakevenRevenue : null;

    // Пересчёт 12 мес. с учётом выбранных опций COGS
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
    const annualCash = Math.round((annual_totals.paid - annualTotalOut) * 100) / 100;
    const annualMargin = annual_totals.revenue > 0 ? (annualProfit / annual_totals.revenue) * 100 : null;
    const profitableMonths = monthly.filter((m) => m.adjusted_profit > 0).length;
    const lossMonths = monthly.filter((m) => m.adjusted_profit < 0).length;

    return {
      warehouseCost,
      extraCogs,
      totalOut,
      netProfit,
      cashFlowNet,
      marginPct,
      verdict,
      breakevenRevenue,
      safetyMargin,
      monthly,
      annualTotalOut,
      annualProfit,
      annualCash,
      annualMargin,
      profitableMonths,
      lossMonths,
    };
  }, [summary, monthly_statement, annual_totals, includeWarehouseMaterials, extraCogsPct]);

  const verdictStyle =
    adjusted.verdict === 'profit'
      ? { bg: 'rgba(16, 185, 129, 0.10)', border: 'rgba(16, 185, 129, 0.45)', color: '#047857', label: 'ФИРМА В ПЛЮСЕ' }
      : adjusted.verdict === 'loss'
        ? { bg: 'rgba(220, 53, 69, 0.10)', border: 'rgba(220, 53, 69, 0.45)', color: '#b91c1c', label: 'ФИРМА В МИНУСЕ' }
        : { bg: 'rgba(245, 158, 11, 0.12)', border: 'rgba(245, 158, 11, 0.45)', color: '#b45309', label: 'ФИРМА НА ГРАНИ НУЛЯ' };

  const handleExportReportXlsx = async () => {
    setIsExporting(true);
    try {
      const XLSX = await import('xlsx');
      const wb = XLSX.utils.book_new();

      const summarySheet = [
        { Показатель: 'Период', Значение: `${data.period.date_from} — ${data.period.date_to}` },
        { Показатель: 'Статус фирмы', Значение: verdictStyle.label },
        { Показатель: 'Выручка (начислено)', Значение: summary.revenue },
        { Показатель: 'Фактически оплачено (Cash In)', Значение: summary.cashflow.paid_total },
        { Показатель: 'в т.ч. Касса (нал/терминал)', Значение: summary.cashflow.cash },
        { Показатель: 'в т.ч. Онлайн-оплаты', Значение: summary.cashflow.online },
        { Показатель: 'в т.ч. Безнал / счёт', Значение: summary.cashflow.invoice },
        { Показатель: 'Дебиторка (долг клиентов)', Значение: summary.cashflow.debt },
        { Показатель: 'Расходы всего (по таблице expenses)', Значение: summary.expenses.total },
        { Показатель: 'в т.ч. ОПEX / аренда / прочее', Значение: summary.expenses.opex },
        { Показатель: 'в т.ч. ФОТ (зарплаты)', Значение: summary.expenses.payroll },
        { Показатель: 'в т.ч. Налоги', Значение: summary.expenses.tax },
        { Показатель: 'в т.ч. Материалы (COGS в расходах)', Значение: summary.expenses.cogs },
        { Показатель: 'Списания со склада (учтено в отчёте)', Значение: adjusted.warehouseCost },
        { Показатель: `Доп. себестоимость (${extraCogsPct}%)`, Значение: adjusted.extraCogs },
        { Показатель: 'Итого затраты', Значение: adjusted.totalOut },
        { Показатель: 'Чистая прибыль (P&L)', Значение: adjusted.netProfit },
        { Показатель: 'Рентабельность, %', Значение: adjusted.marginPct != null ? Number(adjusted.marginPct.toFixed(2)) : '-' },
        { Показатель: 'Денежный поток (Cash Flow)', Значение: adjusted.cashFlowNet },
        { Показатель: 'Точка безубыточности (выручка)', Значение: adjusted.breakevenRevenue != null ? Math.round(adjusted.breakevenRevenue) : '-' },
      ];
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(summarySheet), 'Сводка фирмы');

      const monthlySheet = adjusted.monthly.map((m) => ({
        Месяц: m.month,
        Заказов: m.orders,
        Выручка: m.revenue,
        Оплачено: m.paid,
        Расходы: m.adjusted_expenses,
        'ОПEX': m.opex,
        'ФОТ': m.payroll,
        'Налоги': m.tax,
        'Прибыль (P&L)': m.adjusted_profit,
        'Cash Flow': m.adjusted_cash_flow,
        'Маржа %': m.adjusted_margin_pct != null ? Number(m.adjusted_margin_pct.toFixed(1)) : '-',
        'Накопленная прибыль': m.adjusted_cumulative,
      }));
      XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(monthlySheet), 'По месяцам (12 мес)');

      if (summary.expenses.by_category.length > 0) {
        const expSheet = summary.expenses.by_category.map((c) => ({
          Категория: c.category_name,
          Тип: c.kind,
          Сумма: c.amount,
          'Доля %': c.share_pct,
        }));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(expSheet), 'Структура расходов');
      }

      if (locations_summary.length > 0) {
        const locSheet = locations_summary.map((l) => ({
          Точка: l.name,
          'Выручка (адрес)': l.revenue_sales_point,
          'Выручка (исполнение)': l.revenue_fulfillment,
          Расходы: l.expenses,
          'P&L адреса': l.result_sales_point,
          'P&L площадки': l.result_fulfillment,
        }));
        XLSX.utils.book_append_sheet(wb, XLSX.utils.json_to_sheet(locSheet), 'Вклад точек');
      }

      XLSX.writeFile(wb, `company-financial-report-${data.period.date_from}_${data.period.date_to}.xlsx`);
    } finally {
      setIsExporting(false);
    }
  };

  return (
    <div className="reports-metrics" style={{ marginBottom: '20px' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12, marginBottom: 14 }}>
        <div>
          <h4 className="reports-metrics-title" style={{ marginBottom: 2 }}>
            Сводная финансовая отчётность компании
          </h4>
          <div className="reports-user-info">
            Период: <b>{data.period.date_from}</b> — <b>{data.period.date_to}</b> ({data.period.days} дн.) · сравнение с {previous_period.date_from} — {previous_period.date_to}
          </div>
        </div>
        <button
          type="button"
          className="reports-action-btn reports-export-btn"
          onClick={handleExportReportXlsx}
          disabled={isExporting}
        >
          {isExporting ? 'Формируем Excel...' : 'Скачать отчётность (XLSX)'}
        </button>
      </div>

      {/* Главный баннер: ФИРМА В ПЛЮСЕ или В МИНУСЕ */}
      <div
        style={{
          padding: '16px 18px',
          borderRadius: 12,
          background: verdictStyle.bg,
          border: `1.5px solid ${verdictStyle.border}`,
          marginBottom: 16,
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 16,
        }}
      >
        <div>
          <div style={{ fontSize: 18, fontWeight: 800, color: verdictStyle.color, letterSpacing: '0.02em' }}>
            {verdictStyle.label}
          </div>
          <div style={{ fontSize: 14, marginTop: 4 }}>
            Чистая прибыль (P&L):{' '}
            <strong style={{ color: verdictStyle.color }}>
              {adjusted.netProfit > 0 ? '+' : ''}
              <MoneyAmount value={adjusted.netProfit} decimals={0} />
            </strong>
            {adjusted.marginPct != null && (
              <> (рентабельность <b>{adjusted.marginPct.toFixed(1)}%</b>)</>
            )}
            {' · '}
            Реальный денежный поток (Cash Flow):{' '}
            <strong style={{ color: adjusted.cashFlowNet >= 0 ? '#047857' : '#b91c1c' }}>
              {adjusted.cashFlowNet > 0 ? '+' : ''}
              <MoneyAmount value={adjusted.cashFlowNet} decimals={0} />
            </strong>
          </div>
          <div className="reports-user-info" style={{ marginTop: 4 }}>
            К прошлому периоду: выручка{' '}
            <b>
              {previous_period.revenue_delta_pct != null
                ? `${previous_period.revenue_delta_pct >= 0 ? '+' : ''}${previous_period.revenue_delta_pct.toFixed(1)}%`
                : '—'}
            </b>
            {' · '}расходы{' '}
            <b>
              {previous_period.expenses_delta_pct != null
                ? `${previous_period.expenses_delta_pct >= 0 ? '+' : ''}${previous_period.expenses_delta_pct.toFixed(1)}%`
                : '—'}
            </b>
            {' · '}прибыль{' '}
            <b>
              {previous_period.profit_delta_amount >= 0 ? '+' : ''}
              <MoneyAmount value={previous_period.profit_delta_amount} decimals={0} />
            </b>
          </div>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14, alignItems: 'center' }}>
          <label className="reports-auto-refresh__toggle" style={{ fontSize: 13 }}>
            <input
              type="checkbox"
              checked={includeWarehouseMaterials}
              onChange={(e) => setIncludeWarehouseMaterials(e.target.checked)}
            />
            Учесть списания со склада (
            <MoneyAmount value={summary.warehouse_materials_cost} decimals={0} />)
          </label>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
            Доп. COGS %:
            <input
              type="number"
              min={0}
              max={80}
              step={5}
              className="reports-filter-input"
              style={{ width: 70 }}
              value={extraCogsPct}
              onChange={(e) => setExtraCogsPct(Math.max(0, Math.min(80, Number(e.target.value) || 0)))}
            />
          </label>
        </div>
      </div>

      {/* Ключевые KPI компании */}
      <div className="reports-metrics-grid">
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={summary.revenue} decimals={0} />
          </div>
          <div className="reports-metric-label">
            Выручка ({summary.orders_count} зак., ср. чек {Math.round(summary.avg_check)})
          </div>
        </div>
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={summary.cashflow.paid_total} decimals={0} />
          </div>
          <div className="reports-metric-label">
            Оплачено (собираемость {summary.cashflow.collection_rate_pct != null ? `${summary.cashflow.collection_rate_pct.toFixed(0)}%` : '—'})
          </div>
        </div>
        <div className="reports-metric">
          <div className="reports-metric-value">
            <MoneyAmount value={adjusted.totalOut} decimals={0} />
          </div>
          <div className="reports-metric-label">
            Все затраты компании
          </div>
        </div>
        <div className="reports-metric">
          <div className="reports-metric-value" style={{ color: summary.cashflow.debt > 0 ? '#b45309' : undefined }}>
            <MoneyAmount value={summary.cashflow.debt} decimals={0} />
          </div>
          <div className="reports-metric-label">
            Дебиторка (недооплачено клиентами)
          </div>
        </div>
        <div className="reports-metric">
          <div className="reports-metric-value">
            {adjusted.breakevenRevenue != null ? <MoneyAmount value={adjusted.breakevenRevenue} decimals={0} /> : '—'}
          </div>
          <div className="reports-metric-label">
            Точка безубыточности (мин. выручка)
          </div>
        </div>
        <div className="reports-metric">
          <div
            className="reports-metric-value"
            style={{ color: (adjusted.safetyMargin ?? 0) >= 0 ? 'var(--accent-primary)' : '#dc3545' }}
          >
            {adjusted.safetyMargin != null ? (
              <>
                {adjusted.safetyMargin > 0 ? '+' : ''}
                <MoneyAmount value={adjusted.safetyMargin} decimals={0} />
              </>
            ) : '—'}
          </div>
          <div className="reports-metric-label">
            {(adjusted.safetyMargin ?? 0) >= 0 ? 'Запас прочности выше нуля' : 'Не хватает выручки до нуля'}
          </div>
        </div>
      </div>

      {/* Готовый отчёт ОПиУ + Cash Flow за период */}
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(340px, 1fr))', gap: 16, marginTop: 18 }}>
        <div className="reports-drilldown-table-wrap">
          <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 8 }}>
            Отчёт о прибылях и убытках (ОПиУ) + Cash Flow
          </h5>
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Статья</th>
                <th style={{ textAlign: 'right' }}>Сумма</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td><strong>Выручка всего (начислено)</strong></td>
                <td style={{ textAlign: 'right' }}><strong><MoneyAmount value={summary.revenue} decimals={0} /></strong></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>Офлайн (CRM)</td>
                <td style={{ textAlign: 'right' }}><MoneyAmount value={summary.revenue_by_channel.crm} decimals={0} /></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>Сайт / Telegram / MiniApp</td>
                <td style={{ textAlign: 'right' }}>
                  <MoneyAmount
                    value={
                      summary.revenue_by_channel.website
                      + summary.revenue_by_channel.telegram
                      + summary.revenue_by_channel.mini_app
                    }
                    decimals={0}
                  />
                </td>
              </tr>
              <tr>
                <td><strong>Поступления денег (Cash In)</strong></td>
                <td style={{ textAlign: 'right' }}><strong><MoneyAmount value={summary.cashflow.paid_total} decimals={0} /></strong></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>Касса (нал / терминал) · Онлайн · Безнал</td>
                <td style={{ textAlign: 'right', fontSize: 12 }}>
                  <MoneyAmount value={summary.cashflow.cash} decimals={0} /> ·{' '}
                  <MoneyAmount value={summary.cashflow.online} decimals={0} /> ·{' '}
                  <MoneyAmount value={summary.cashflow.invoice} decimals={0} />
                </td>
              </tr>
              <tr>
                <td><strong>Расходы всего</strong></td>
                <td style={{ textAlign: 'right', color: '#dc3545' }}><strong>−<MoneyAmount value={adjusted.totalOut} decimals={0} /></strong></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>ОПEX (аренда, коммуналка, прочее)</td>
                <td style={{ textAlign: 'right' }}><MoneyAmount value={summary.expenses.opex} decimals={0} /></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>ФОТ (зарплаты)</td>
                <td style={{ textAlign: 'right' }}><MoneyAmount value={summary.expenses.payroll} decimals={0} /></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>Налоги</td>
                <td style={{ textAlign: 'right' }}><MoneyAmount value={summary.expenses.tax} decimals={0} /></td>
              </tr>
              <tr>
                <td style={{ paddingLeft: 20 }}>Материалы / COGS (расходы + склад/доп.)</td>
                <td style={{ textAlign: 'right' }}>
                  <MoneyAmount value={summary.expenses.cogs + adjusted.warehouseCost + adjusted.extraCogs} decimals={0} />
                </td>
              </tr>
              <tr style={{ background: 'var(--bg-secondary, #f8fafc)' }}>
                <td><strong>Чистая прибыль (P&L)</strong></td>
                <td style={{ textAlign: 'right', fontWeight: 700, color: adjusted.netProfit >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                  {adjusted.netProfit > 0 ? '+' : ''}
                  <MoneyAmount value={adjusted.netProfit} decimals={0} />
                </td>
              </tr>
              <tr style={{ background: 'var(--bg-secondary, #f8fafc)' }}>
                <td><strong>Чистый денежный поток (Cash Flow)</strong></td>
                <td style={{ textAlign: 'right', fontWeight: 700, color: adjusted.cashFlowNet >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                  {adjusted.cashFlowNet > 0 ? '+' : ''}
                  <MoneyAmount value={adjusted.cashFlowNet} decimals={0} />
                </td>
              </tr>
            </tbody>
          </table>
        </div>

        {/* Структура расходов и вклад точек */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          <div className="reports-drilldown-table-wrap">
            <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 8 }}>
              Вклад точек в итог компании
            </h5>
            <table className="reports-drilldown-table">
              <thead>
                <tr>
                  <th>Точка</th>
                  <th>Выручка (адрес)</th>
                  <th>Расходы</th>
                  <th>P&L адреса</th>
                  <th>P&L площадки</th>
                </tr>
              </thead>
              <tbody>
                {locations_summary.map((l) => (
                  <tr key={l.department_id}>
                    <td><strong>{l.name}</strong></td>
                    <td><MoneyAmount value={l.revenue_sales_point} decimals={0} /></td>
                    <td><MoneyAmount value={l.expenses} decimals={0} /></td>
                    <td style={{ color: l.result_sales_point >= 0 ? 'var(--accent-primary)' : '#dc3545', fontWeight: 600 }}>
                      <MoneyAmount value={l.result_sales_point} decimals={0} />
                    </td>
                    <td style={{ color: l.result_fulfillment >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                      <MoneyAmount value={l.result_fulfillment} decimals={0} />
                    </td>
                  </tr>
                ))}
                {summary.expenses.company_wide_total > 0 && (
                  <tr>
                    <td>Общефирменные расходы</td>
                    <td>—</td>
                    <td><MoneyAmount value={summary.expenses.company_wide_total} decimals={0} /></td>
                    <td style={{ color: '#dc3545' }}>−<MoneyAmount value={summary.expenses.company_wide_total} decimals={0} /></td>
                    <td style={{ color: '#dc3545' }}>−<MoneyAmount value={summary.expenses.company_wide_total} decimals={0} /></td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>

          {summary.expenses.by_category.length > 0 && (
            <div className="reports-drilldown-table-wrap">
              <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 8 }}>
                Топ статей расходов за период
              </h5>
              <table className="reports-drilldown-table">
                <thead>
                  <tr>
                    <th>Категория</th>
                    <th>Сумма</th>
                    <th>Доля</th>
                  </tr>
                </thead>
                <tbody>
                  {summary.expenses.by_category.slice(0, 8).map((c, idx) => (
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
      </div>

      {/* Помесячная отчётность компании за 12 месяцев */}
      <div style={{ marginTop: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'baseline', flexWrap: 'wrap', gap: 8, marginBottom: 8 }}>
          <h5 className="reports-metrics-title" style={{ fontSize: 14, marginBottom: 0 }}>
            Помесячная отчётность компании за {annual_totals.months_count} мес.
          </h5>
          <div className="reports-user-info">
            Прибыльных мес.: <b style={{ color: '#047857' }}>{adjusted.profitableMonths}</b> · Убыточных:{' '}
            <b style={{ color: '#b91c1c' }}>{adjusted.lossMonths}</b> · Итог за год:{' '}
            <b style={{ color: adjusted.annualProfit >= 0 ? '#047857' : '#b91c1c' }}>
              {adjusted.annualProfit > 0 ? '+' : ''}
              <MoneyAmount value={adjusted.annualProfit} decimals={0} />
            </b>
          </div>
        </div>
        <div className="reports-drilldown-table-wrap">
          <table className="reports-drilldown-table">
            <thead>
              <tr>
                <th>Месяц</th>
                <th>Заказов</th>
                <th>Выручка</th>
                <th>Оплачено</th>
                <th>Расходы</th>
                <th>Прибыль (P&L)</th>
                <th>Cash Flow</th>
                <th>Маржа</th>
                <th>Накопл. итог</th>
              </tr>
            </thead>
            <tbody>
              {adjusted.monthly.map((m) => (
                <tr key={m.month}>
                  <td><strong>{m.month}</strong></td>
                  <td>{m.orders}</td>
                  <td><MoneyAmount value={m.revenue} decimals={0} /></td>
                  <td><MoneyAmount value={m.paid} decimals={0} /></td>
                  <td><MoneyAmount value={m.adjusted_expenses} decimals={0} /></td>
                  <td style={{ color: m.adjusted_profit >= 0 ? 'var(--accent-primary)' : '#dc3545', fontWeight: 600 }}>
                    {m.adjusted_profit > 0 ? '+' : ''}
                    <MoneyAmount value={m.adjusted_profit} decimals={0} />
                  </td>
                  <td style={{ color: m.adjusted_cash_flow >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                    {m.adjusted_cash_flow > 0 ? '+' : ''}
                    <MoneyAmount value={m.adjusted_cash_flow} decimals={0} />
                  </td>
                  <td>{m.adjusted_margin_pct != null ? `${m.adjusted_margin_pct.toFixed(1)}%` : '—'}</td>
                  <td style={{ color: m.adjusted_cumulative >= 0 ? undefined : '#dc3545' }}>
                    {m.adjusted_cumulative > 0 ? '+' : ''}
                    <MoneyAmount value={m.adjusted_cumulative} decimals={0} />
                  </td>
                </tr>
              ))}
              <tr style={{ background: 'var(--bg-secondary, #f8fafc)', fontWeight: 700 }}>
                <td>Итого за {annual_totals.months_count} мес.</td>
                <td>{annual_totals.orders}</td>
                <td><MoneyAmount value={annual_totals.revenue} decimals={0} /></td>
                <td><MoneyAmount value={annual_totals.paid} decimals={0} /></td>
                <td><MoneyAmount value={adjusted.annualTotalOut} decimals={0} /></td>
                <td style={{ color: adjusted.annualProfit >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                  {adjusted.annualProfit > 0 ? '+' : ''}
                  <MoneyAmount value={adjusted.annualProfit} decimals={0} />
                </td>
                <td style={{ color: adjusted.annualCash >= 0 ? 'var(--accent-primary)' : '#dc3545' }}>
                  {adjusted.annualCash > 0 ? '+' : ''}
                  <MoneyAmount value={adjusted.annualCash} decimals={0} />
                </td>
                <td>{adjusted.annualMargin != null ? `${adjusted.annualMargin.toFixed(1)}%` : '—'}</td>
                <td>—</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
