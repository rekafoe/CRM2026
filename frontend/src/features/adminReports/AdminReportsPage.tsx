import React, { useEffect, useMemo, useState } from 'react';
import { useAdminBack } from '../../hooks/useAdminBack';
import { useAnalytics } from './hooks/useAnalytics';
import { ProductAnalytics } from './components/ProductAnalytics';
import { FinancialAnalytics } from './components/FinancialAnalytics';
import { OrderStatusAnalytics } from './components/OrderStatusAnalytics';
import { ManagerAnalytics } from './components/ManagerAnalytics';
import { MaterialsAnalytics } from './components/MaterialsAnalytics';
import { TimeAnalytics } from './components/TimeAnalytics';
import { LocationRevenueAnalytics } from './components/LocationRevenueAnalytics';
import { PnLAnalytics } from './components/PnLAnalytics';
import { CompanyFinancialReport } from './components/CompanyFinancialReport';
import { buildRevenueMonthForecast } from './revenueMonthForecast';
import { EarningsBarChart } from '../../pages/admin/earnings/EarningsBarChart';
import { AnalyticsTab } from './types';
import { api, getAnalyticsOrderReasons, getAnalyticsOrdersList, getYearlyRevenue, getDepartments, getExpenseSummary, updateReasonPresetsSettings, type Department } from '../../api';
import { Button } from '../../components/common';
import { AppIcon, BynSymbol, MoneyAmount } from '../../components/ui';
import { OrderStamp } from '../../components/order/OrderStamp';
import { useReasonPresets } from '../../components/common/useReasonPresets';

import './AdminReportsPage.css';

interface AdminReportsPageProps {
  onBack?: () => void;
}


type MarkupSetting = {
  id: number;
  setting_name: string;
  setting_value: number;
  description?: string;
  is_active?: number;
};

const DASHBOARD_SETTING_META = {
  report_alert_cancellation_warn: { description: 'Dashboard: порог warn по отменам, %' },
  report_alert_cancellation_critical: { description: 'Dashboard: порог critical по отменам, %' },
  report_alert_pending_warn: { description: 'Dashboard: порог warn по pending предоплатам, %' },
  report_alert_pending_critical: { description: 'Dashboard: порог critical по pending предоплатам, %' },
  report_alert_sla_warn_hours: { description: 'Dashboard: порог warn по SLA, часы' },
  report_alert_sla_critical_hours: { description: 'Dashboard: порог critical по SLA, часы' },
  report_plan_orders: { description: 'Dashboard: план по заказам (за выбранный период)' },
  report_plan_revenue: { description: 'Dashboard: план по выручке (за выбранный период)' },
} as const;

const getScopedSettingName = (baseName: keyof typeof DASHBOARD_SETTING_META, deptId?: number) =>
  deptId ? `${baseName}__dept_${deptId}` : baseName;

export const AdminReportsPage: React.FC<AdminReportsPageProps> = ({ onBack }) => {
  const goBack = useAdminBack();
  const handleBack = onBack ?? goBack;
  const {
    productData,
    financialData,
    orderStatusData,
    managerData,
    materialsData,
    timeData,
    locationRevenueData,
    locationProfitabilityData,
    companyReportData,
    pnlData,
    isLoading,
    loadError,
    period,
    dateFrom,
    dateTo,
    periodParams,
    activeTab,
    departmentId,
    includePayroll,
    includeCogs,
    loadAnalytics,
    setActiveTab,
    setPeriod,
    setDateRange,
    setDepartmentId,
    setIncludePayroll,
    setIncludeCogs,
    refreshAnalytics,
    hasData,
    totalStats
  } = useAnalytics();

  const [departments, setDepartments] = useState<Department[]>([]);
  const [autoRefreshEnabled, setAutoRefreshEnabled] = useState(true);
  const [autoRefreshSeconds, setAutoRefreshSeconds] = useState<number>(60);
  const [isExportingXlsx, setIsExportingXlsx] = useState(false);
  const [alertThresholds, setAlertThresholds] = useState({
    cancellationWarn: 10,
    cancellationCritical: 20,
    pendingWarn: 20,
    pendingCritical: 35,
    slaWarnHours: 24,
    slaCriticalHours: 48,
  });
  const [planTargets, setPlanTargets] = useState({
    ordersPlan: 0,
    revenuePlan: 0,
  });
  const [periodExpensesTotal, setPeriodExpensesTotal] = useState(0);
  const [settingsSaving, setSettingsSaving] = useState(false);
  const [settingsDirty, setSettingsDirty] = useState(false);
  const [dashboardSettingsByName, setDashboardSettingsByName] = useState<Record<string, MarkupSetting>>({});
  const [drilldownOpen, setDrilldownOpen] = useState(false);
  const [drilldownLoading, setDrilldownLoading] = useState(false);
  const [drilldownTitle, setDrilldownTitle] = useState('Детализация KPI');
  const [drilldownStatus, setDrilldownStatus] = useState<string>('all');
  const [drilldownOrders, setDrilldownOrders] = useState<Array<{
    id: number;
    number: string;
    status: number;
    status_name?: string;
    created_at: string;
    prepayment_status?: string | null;
    prepayment_status_label?: string;
    payment_method?: string | null;
    prepayment_amount: number;
    discount_percent: number;
    user_id?: number | null;
    user_name?: string | null;
    order_total: number;
  }>>([]);
  const [drilldownSummary, setDrilldownSummary] = useState<{ total_orders: number; total_revenue: number }>({
    total_orders: 0,
    total_revenue: 0,
  });
  const [drilldownReasonFilter, setDrilldownReasonFilter] = useState<string>('');
  const [drilldownOffset, setDrilldownOffset] = useState(0);
  const drilldownPageSize = 100;
  const [yearlyRevenue, setYearlyRevenue] = useState<{
    total_revenue: number;
    total_orders: number;
    by_month: Array<{ month: string; orders: number; revenue: number }>;
  } | null>(null);
  const [yearlyRevenueLoading, setYearlyRevenueLoading] = useState(false);
  const [reasonStatsLoading, setReasonStatsLoading] = useState(false);
  const [orderReasonStats, setOrderReasonStats] = useState<{
    cancellation_total: number;
    delayed_total: number;
    cancellation_reasons: Array<{ reason: string; reason_code: string; count: number; percent: number }>;
    delay_reasons: Array<{ reason: string; reason_code: string; count: number; percent: number }>;
    notes?: string;
  }>({
    cancellation_total: 0,
    delayed_total: 0,
    cancellation_reasons: [],
    delay_reasons: [],
  });
  const [reasonPresetsSaving, setReasonPresetsSaving] = useState(false);
  const [reasonPresetsDraft, setReasonPresetsDraft] = useState({
    delete: '',
    status_cancel: '',
    online_cancel: '',
  });
  const { presets: reasonPresets, setLocalPresets } = useReasonPresets();

  useEffect(() => {
    getDepartments().then(r => setDepartments(r.data ?? [])).catch(() => setDepartments([]));
  }, []);

  useEffect(() => {
    loadAnalytics();
  }, []);

  const loadDashboardSettings = async (selectedDepartmentId?: number) => {
    try {
      const res = await api.get<MarkupSetting[]>('/pricing/markup-settings');
      const rows = Array.isArray(res.data) ? res.data : [];
      const byName = rows.reduce<Record<string, MarkupSetting>>((acc, row) => {
        acc[row.setting_name] = row;
        return acc;
      }, {});
      setDashboardSettingsByName(byName);

      const pickValue = (baseName: keyof typeof DASHBOARD_SETTING_META, fallback: number) => {
        const scopedName = getScopedSettingName(baseName, selectedDepartmentId);
        const scopedValue = byName[scopedName]?.setting_value;
        if (scopedValue !== undefined && scopedValue !== null) {
          return Number(scopedValue);
        }
        const globalValue = byName[baseName]?.setting_value;
        if (globalValue !== undefined && globalValue !== null) {
          return Number(globalValue);
        }
        return fallback;
      };

      setAlertThresholds((prev) => ({
        cancellationWarn: pickValue('report_alert_cancellation_warn', prev.cancellationWarn),
        cancellationCritical: pickValue('report_alert_cancellation_critical', prev.cancellationCritical),
        pendingWarn: pickValue('report_alert_pending_warn', prev.pendingWarn),
        pendingCritical: pickValue('report_alert_pending_critical', prev.pendingCritical),
        slaWarnHours: pickValue('report_alert_sla_warn_hours', prev.slaWarnHours),
        slaCriticalHours: pickValue('report_alert_sla_critical_hours', prev.slaCriticalHours),
      }));
      setPlanTargets((prev) => ({
        ordersPlan: pickValue('report_plan_orders', prev.ordersPlan),
        revenuePlan: pickValue('report_plan_revenue', prev.revenuePlan),
      }));
      setSettingsDirty(false);
    } catch {
      // Для старых инсталляций, где endpoint временно недоступен, оставляем локальные дефолты.
    }
  };

  useEffect(() => {
    void loadDashboardSettings(departmentId);
  }, []);

  const upsertDashboardSetting = async (settingName: keyof typeof DASHBOARD_SETTING_META, value: number, selectedDepartmentId?: number) => {
    const scopedSettingName = getScopedSettingName(settingName, selectedDepartmentId);
    const existing = dashboardSettingsByName[scopedSettingName];
    const scopeLabel = selectedDepartmentId ? ` [department:${selectedDepartmentId}]` : ' [global]';
    const payload = {
      setting_name: scopedSettingName,
      setting_value: Number.isFinite(value) ? value : 0,
      description: `${DASHBOARD_SETTING_META[settingName].description}${scopeLabel}`,
      is_active: 1,
    };

    if (existing?.id) {
      try {
        await api.put(`/pricing/markup-settings/${existing.id}`, payload);
        return;
      } catch {
        // Если запись удалили параллельно, ниже сделаем create.
      }
    }
    await api.post('/pricing/markup-settings', payload);
  };

  const saveDashboardSettings = async () => {
    setSettingsSaving(true);
    try {
      await Promise.all([
        upsertDashboardSetting('report_alert_cancellation_warn', alertThresholds.cancellationWarn, departmentId),
        upsertDashboardSetting('report_alert_cancellation_critical', alertThresholds.cancellationCritical, departmentId),
        upsertDashboardSetting('report_alert_pending_warn', alertThresholds.pendingWarn, departmentId),
        upsertDashboardSetting('report_alert_pending_critical', alertThresholds.pendingCritical, departmentId),
        upsertDashboardSetting('report_alert_sla_warn_hours', alertThresholds.slaWarnHours, departmentId),
        upsertDashboardSetting('report_alert_sla_critical_hours', alertThresholds.slaCriticalHours, departmentId),
        upsertDashboardSetting('report_plan_orders', planTargets.ordersPlan, departmentId),
        upsertDashboardSetting('report_plan_revenue', planTargets.revenuePlan, departmentId),
      ]);
      await loadDashboardSettings(departmentId);
    } finally {
      setSettingsSaving(false);
    }
  };

  const handleTabChange = (tab: AnalyticsTab) => {
    setActiveTab(tab);
    loadAnalytics(tab, periodParams, departmentId, { includePayroll, includeCogs });
  };

  const handlePeriodChange = (newPeriod: number) => {
    setPeriod(newPeriod);
    setDateRange(undefined, undefined);
    loadAnalytics(activeTab, { period: newPeriod }, departmentId, { includePayroll, includeCogs });
  };

  const handleDepartmentChange = (newDeptId: number | '') => {
    const id = newDeptId === '' ? undefined : newDeptId;
    setDepartmentId(id);
    loadAnalytics(activeTab, periodParams, id, { includePayroll, includeCogs });
    void loadDashboardSettings(id);
  };

  const handleDateRangeChange = (from: string, to: string) => {
    setDateRange(from || undefined, to || undefined);
    if (from && to) {
      loadAnalytics(activeTab, { period, dateFrom: from, dateTo: to }, departmentId, { includePayroll, includeCogs });
    }
  };

  const clearDateRange = () => {
    setDateRange(undefined, undefined);
    loadAnalytics(activeTab, { period }, departmentId, { includePayroll, includeCogs });
  };

  const shiftCalendarMonth = (delta: number) => {
    let baseYear: number;
    let baseMonthIndex: number;
    if (dateFrom && /^\d{4}-\d{2}-\d{2}$/.test(dateFrom)) {
      const [y, m] = dateFrom.split('-').map(Number);
      baseYear = y;
      baseMonthIndex = m - 1;
    } else {
      const now = new Date();
      baseYear = now.getFullYear();
      baseMonthIndex = now.getMonth();
    }
    const target = new Date(baseYear, baseMonthIndex + delta, 1);
    const y = target.getFullYear();
    const m = target.getMonth();
    const lastDay = new Date(y, m + 1, 0).getDate();
    const from = `${y}-${String(m + 1).padStart(2, '0')}-01`;
    const to = `${y}-${String(m + 1).padStart(2, '0')}-${String(lastDay).padStart(2, '0')}`;
    handleDateRangeChange(from, to);
  };

  const handlePnLToggle = (next: { includePayroll?: boolean; includeCogs?: boolean }) => {
    const payroll = next.includePayroll ?? includePayroll;
    const cogs = next.includeCogs ?? includeCogs;
    if (next.includePayroll !== undefined) setIncludePayroll(next.includePayroll);
    if (next.includeCogs !== undefined) setIncludeCogs(next.includeCogs);
    loadAnalytics('pnl', periodParams, departmentId, { includePayroll: payroll, includeCogs: cogs });
  };

  const handleExportJSON = () => {
    const data = { productData, financialData, orderStatusData, managerData, materialsData, timeData };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `analytics-${new Date().toISOString().split('T')[0]}.json`;
    a.click();
    URL.revokeObjectURL(url);
  };

  const loadDrilldownOrders = async (
    status: string,
    title?: string,
    reasonFilter?: string,
    offset = 0,
    overrideDateFrom?: string,
    overrideDateTo?: string,
  ) => {
    setDrilldownLoading(true);
    if (title) setDrilldownTitle(title);
    setDrilldownStatus(status);
    setDrilldownReasonFilter(reasonFilter || '');
    setDrilldownOffset(offset);
    try {
      const effectiveDateFrom = overrideDateFrom ?? dateFrom;
      const effectiveDateTo = overrideDateTo ?? dateTo;
      const res = await getAnalyticsOrdersList({
        ...(effectiveDateFrom && effectiveDateTo
          ? { date_from: effectiveDateFrom, date_to: effectiveDateTo }
          : { period: String(period) }),
        status,
        reason_filter: reasonFilter || undefined,
        department_id: departmentId,
        limit: drilldownPageSize,
        offset,
      });
      setDrilldownOrders(res.data?.orders ?? []);
      setDrilldownSummary(res.data?.summary ?? { total_orders: 0, total_revenue: 0 });
      setDrilldownOpen(true);
    } finally {
      setDrilldownLoading(false);
    }
  };

  const loadOrderReasonStats = async () => {
    setReasonStatsLoading(true);
    try {
      const res = await getAnalyticsOrderReasons({
        ...(dateFrom && dateTo ? { date_from: dateFrom, date_to: dateTo } : { period: String(period) }),
        department_id: departmentId,
      });
      setOrderReasonStats({
        cancellation_total: Number(res.data?.cancellation_total || 0),
        delayed_total: Number(res.data?.delayed_total || 0),
        cancellation_reasons: res.data?.cancellation_reasons ?? [],
        delay_reasons: res.data?.delay_reasons ?? [],
        notes: res.data?.notes,
      });
    } finally {
      setReasonStatsLoading(false);
    }
  };

  useEffect(() => {
    void loadOrderReasonStats();
  }, [period, dateFrom, dateTo, departmentId]);

  useEffect(() => {
    let cancelled = false;
    const loadPeriodExpenses = async () => {
      try {
        let from = dateFrom;
        let to = dateTo;
        if (!from || !to) {
          const end = new Date();
          const start = new Date();
          start.setDate(end.getDate() - Math.max(1, Number(period) || 30) + 1);
          from = start.toISOString().slice(0, 10);
          to = end.toISOString().slice(0, 10);
        }
        const res = await getExpenseSummary({ date_from: from, date_to: to });
        const summary = res.data;
        if (!summary) {
          if (!cancelled) setPeriodExpensesTotal(0);
          return;
        }
        let total = Number(summary.total) || 0;
        if (departmentId != null) {
          const row = (summary.by_department || []).find(
            (d) => d.department_id != null && Number(d.department_id) === Number(departmentId)
          );
          total = Number(row?.total) || 0;
        }
        if (!cancelled) setPeriodExpensesTotal(total);
      } catch {
        if (!cancelled) setPeriodExpensesTotal(0);
      }
    };
    void loadPeriodExpenses();
    return () => {
      cancelled = true;
    };
  }, [period, dateFrom, dateTo, departmentId]);

  const loadYearlyRevenue = async (deptId?: number) => {
    setYearlyRevenueLoading(true);
    try {
      const now = new Date();
      const yearDateTo = now.toISOString().slice(0, 10);
      const yearDateFrom = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate() + 1)
        .toISOString().slice(0, 10);

      // Пробуем новый endpoint с разбивкой по месяцам
      let byMonth: Array<{ month: string; orders: number; revenue: number }> = [];
      try {
        const yearlyRes = await getYearlyRevenue({ department_id: deptId });
        byMonth = yearlyRes.data?.by_month ?? [];
      } catch {
        // Новый endpoint ещё не задеплоен — by_month останется пустым
      }

      // Итоговую сумму берём из существующего endpoint (всегда работает)
      const listRes = await getAnalyticsOrdersList({
        date_from: yearDateFrom,
        date_to: yearDateTo,
        status: 'revenue',
        department_id: deptId,
        limit: 1,
        offset: 0,
      });
      const summary = listRes.data?.summary ?? { total_orders: 0, total_revenue: 0 };
      setYearlyRevenue({
        total_revenue: summary.total_revenue,
        total_orders: summary.total_orders,
        by_month: byMonth,
      });
    } catch {
      // не блокируем страницу при ошибке
    } finally {
      setYearlyRevenueLoading(false);
    }
  };

  useEffect(() => {
    void loadYearlyRevenue(departmentId);
  }, [departmentId]);

  useEffect(() => {
    setReasonPresetsDraft({
      delete: (reasonPresets.delete || []).join('\n'),
      status_cancel: (reasonPresets.status_cancel || []).join('\n'),
      online_cancel: (reasonPresets.online_cancel || []).join('\n'),
    });
  }, [reasonPresets.delete, reasonPresets.status_cancel, reasonPresets.online_cancel]);

  const saveReasonPresets = async () => {
    const toList = (raw: string) =>
      Array.from(
        new Set(
          String(raw || '')
            .split('\n')
            .map((x) => x.trim())
            .filter(Boolean)
            .map((x) => x.slice(0, 120))
        )
      );
    const payload = {
      delete: toList(reasonPresetsDraft.delete),
      status_cancel: toList(reasonPresetsDraft.status_cancel),
      online_cancel: toList(reasonPresetsDraft.online_cancel),
    };
    setReasonPresetsSaving(true);
    try {
      await updateReasonPresetsSettings(payload);
      setLocalPresets(payload);
    } finally {
      setReasonPresetsSaving(false);
    }
  };

  const handleAlertNavigate = (tab?: AnalyticsTab) => {
    if (!tab) return;
    setActiveTab(tab);
    loadAnalytics(tab, periodParams, departmentId, { includePayroll, includeCogs });
  };

  useEffect(() => {
    if (!autoRefreshEnabled) return;
    const intervalMs = Math.max(10, autoRefreshSeconds) * 1000;
    const intervalId = setInterval(() => {
      void refreshAnalytics();
    }, intervalMs);
    return () => clearInterval(intervalId);
  }, [autoRefreshEnabled, autoRefreshSeconds, refreshAnalytics]);

  const alerts = (() => {
    const items: Array<{ level: 'ok' | 'warn' | 'critical'; title: string; description: string; tab?: AnalyticsTab }> = [];

    const totalOrdersFromFunnel = orderStatusData?.statusFunnel?.reduce((sum, row) => {
      const name = String(row.status_name || '').trim();
      if (name === 'Ожидает' || Number(row.status) === 0) return sum;
      return sum + Number(row.count || 0);
    }, 0) || 0;
    const cancelledOrders = Number(orderStatusData?.cancellationReasons?.cancelled_count || 0);
    const cancellationRate = totalOrdersFromFunnel > 0 ? (cancelledOrders / totalOrdersFromFunnel) * 100 : 0;
    if (cancellationRate >= alertThresholds.cancellationCritical) {
      items.push({
        level: 'critical',
        title: 'Высокий процент отмен',
        description: `Отмены ${cancellationRate.toFixed(1)}% (${cancelledOrders} из ${totalOrdersFromFunnel})`,
        tab: 'overview',
      });
    } else if (cancellationRate >= alertThresholds.cancellationWarn) {
      items.push({
        level: 'warn',
        title: 'Растут отмены заказов',
        description: `Отмены ${cancellationRate.toFixed(1)}% (${cancelledOrders} из ${totalOrdersFromFunnel})`,
        tab: 'overview',
      });
    }

    const pendingPrepayment = Number(financialData?.prepaymentAnalysis?.total_pending_prepayment || 0);
    const paidPrepayment = Number(financialData?.prepaymentAnalysis?.total_paid_prepayment || 0);
    const prepaymentTotal = pendingPrepayment + paidPrepayment;
    const pendingShare = prepaymentTotal > 0 ? (pendingPrepayment / prepaymentTotal) * 100 : 0;
    if (pendingShare >= alertThresholds.pendingCritical) {
      items.push({
        level: 'critical',
        title: 'Большой объём неоплаченных предоплат',
        description: `${pendingShare.toFixed(1)}% предоплат в статусе pending`,
        tab: 'overview',
      });
    } else if (pendingShare >= alertThresholds.pendingWarn) {
      items.push({
        level: 'warn',
        title: 'Неоплаченные предоплаты выше нормы',
        description: `${pendingShare.toFixed(1)}% предоплат в статусе pending`,
        tab: 'overview',
      });
    }

    const avgHoursToComplete = Number(orderStatusData?.avgProcessingTime?.avg_hours_to_complete || 0);
    if (avgHoursToComplete >= alertThresholds.slaCriticalHours) {
      items.push({
        level: 'critical',
        title: 'Просадка SLA по срокам',
        description: `Среднее время выполнения ${avgHoursToComplete.toFixed(1)} ч`,
        tab: 'time',
      });
    } else if (avgHoursToComplete >= alertThresholds.slaWarnHours) {
      items.push({
        level: 'warn',
        title: 'Увеличилось время выполнения',
        description: `Среднее время выполнения ${avgHoursToComplete.toFixed(1)} ч`,
        tab: 'time',
      });
    }

    if (items.length === 0) {
      items.push({
        level: 'ok',
        title: 'Критичных отклонений не обнаружено',
        description: 'Ключевые показатели находятся в рабочем диапазоне',
      });
    }

    return items;
  })();

  const ordersFact = totalStats.totalOrders;
  const ordersPlan = Math.max(0, Number(planTargets.ordersPlan) || 0);
  const ordersPlanPercent = ordersPlan > 0 ? (ordersFact / ordersPlan) * 100 : null;

  const revenueForecast = useMemo(
    () => buildRevenueMonthForecast(yearlyRevenue?.by_month ?? []),
    [yearlyRevenue],
  );
  const revenueFact = totalStats.totalRevenue;
  const revenuePlan = Math.max(0, Number(planTargets.revenuePlan) || 0);
  const revenuePlanPercent = revenuePlan > 0 ? (revenueFact / revenuePlan) * 100 : null;
  const expensesFact = periodExpensesTotal;
  const netAfterExpenses = revenueFact - expensesFact;
  const selectedDepartmentName = departmentId
    ? departments.find((d) => d.id === departmentId)?.name || `#${departmentId}`
    : null;
  const totalCreated = orderStatusData?.statusConversion?.reduce((sum, row) => sum + Number(row.total_created || 0), 0) || 0;
  const totalPaid = Number(financialData?.prepaymentAnalysis?.paid_prepayments || 0);
  const totalCompleted = orderStatusData?.statusConversion?.reduce((sum, row) => sum + Number(row.completed_orders || 0), 0) || 0;
  const pendingOrdersCount = Number(financialData?.prepaymentAnalysis?.pending_prepayments || 0);
  const pendingOrdersAmount = Number(financialData?.prepaymentAnalysis?.total_pending_prepayment || 0);
  const avgCheckCurrent = Number(
    financialData?.avgCheckSummary?.current_avg_check ??
    (totalStats.totalOrders > 0 ? totalStats.totalRevenue / totalStats.totalOrders : 0)
  );
  const avgCheckTrendPercent = financialData?.avgCheckSummary?.trend_percent ?? null;

  const paidFromCreatedPercent = totalCreated > 0 ? (totalPaid / totalCreated) * 100 : null;
  const completedFromPaidPercent = totalPaid > 0 ? (totalCompleted / totalPaid) * 100 : null;
  const completedFromCreatedPercent = totalCreated > 0 ? (totalCompleted / totalCreated) * 100 : null;

  const buildXlsxSheets = () => {
    const summaryRows = [
      { Показатель: 'Всего заказов', Значение: totalStats.totalOrders },
      { Показатель: 'Общая выручка', Значение: totalStats.totalRevenue },
      { Показатель: 'Расходы', Значение: expensesFact },
      { Показатель: 'Выручка минус расходы', Значение: netAfterExpenses },
      { Показатель: 'План заказов', Значение: ordersPlan },
      { Показатель: 'Факт/План заказов, %', Значение: ordersPlan > 0 ? Number(ordersPlanPercent?.toFixed(2) || 0) : '-' },
      { Показатель: 'План выручки', Значение: revenuePlan },
      { Показатель: 'Факт/План выручки, %', Значение: revenuePlan > 0 ? Number(revenuePlanPercent?.toFixed(2) || 0) : '-' },
      { Показатель: 'Создано заказов', Значение: totalCreated },
      { Показатель: 'Оплачено предоплат', Значение: totalPaid },
      { Показатель: 'Выдано заказов', Значение: totalCompleted },
      { Показатель: 'Конверсия создано→оплачено, %', Значение: paidFromCreatedPercent != null ? Number(paidFromCreatedPercent.toFixed(2)) : '-' },
      { Показатель: 'Конверсия оплачено→выдано, %', Значение: completedFromPaidPercent != null ? Number(completedFromPaidPercent.toFixed(2)) : '-' },
      { Показатель: 'Конверсия создано→выдано, %', Значение: completedFromCreatedPercent != null ? Number(completedFromCreatedPercent.toFixed(2)) : '-' },
      { Показатель: 'Средний чек, BYN', Значение: Number(avgCheckCurrent.toFixed(2)) },
      { Показатель: 'Динамика среднего чека к прошлому периоду, %', Значение: avgCheckTrendPercent != null ? Number(avgCheckTrendPercent.toFixed(2)) : '-' },
      { Показатель: 'Активных менеджеров', Значение: totalStats.uniqueUsers },
      { Показатель: 'Продуктов в анализе', Значение: totalStats.reportsCount },
      { Показатель: 'Период (дней)', Значение: period },
      { Показатель: 'Дата от', Значение: dateFrom || '-' },
      { Показатель: 'Дата до', Значение: dateTo || '-' },
      { Показатель: 'Департамент', Значение: departmentId ?? 'Все' },
      { Показатель: 'Экспортированная вкладка', Значение: activeTab },
      { Показатель: 'Дата экспорта', Значение: new Date().toISOString() },
    ];

    const sheets: Array<{ name: string; rows: Array<Record<string, any>> }> = [
      { name: 'Сводка', rows: summaryRows },
    ];

    if (activeTab === 'overview') {
      if (productData?.productPopularity?.length) {
        sheets.push({
          name: 'Продукты',
          rows: productData.productPopularity.map((r) => ({
            Продукт: r.product_type,
            'Заказов': r.order_count,
            'Количество': r.total_quantity,
            'Выручка': r.total_revenue,
            'Средняя цена': r.avg_price,
          })),
        });
      }
      if (financialData?.productProfitability?.length) {
        sheets.push({
          name: 'Финансы',
          rows: financialData.productProfitability.map((r) => ({
            Продукт: r.product_type,
            'Выручка': r.total_revenue,
            'Заказов': r.order_count,
            'Средний чек': r.avg_order_value,
            'Единиц': r.total_items,
          })),
        });
      }
      if (orderStatusData?.statusFunnel?.length) {
        sheets.push({
          name: 'Статусы',
          rows: orderStatusData.statusFunnel.map((r) => ({
            Статус: r.status_name,
            'Количество': r.count,
            'Сумма': r.total_amount,
            'Средняя сумма': r.avg_amount,
          })),
        });
      }
    }

    if (activeTab === 'managers' && managerData?.managerEfficiency?.length) {
      sheets.push({
        name: 'Менеджеры',
        rows: managerData.managerEfficiency.map((r) => ({
          Менеджер: r.user_name,
          'Заказов': r.total_orders,
          'Выполнено': r.completed_orders,
          'Отменено': r.cancelled_orders,
          'Выручка': r.total_revenue,
          'Средний чек': r.avg_order_value,
          'Среднее время (ч)': r.avg_processing_hours,
        })),
      });
    }

    if (activeTab === 'materials' && materialsData?.abcAnalysis?.length) {
      sheets.push({
        name: 'Материалы',
        rows: materialsData.abcAnalysis.map((r) => ({
          Материал: r.material_name,
          Категория: r.category_name,
          'Потреблено': r.total_consumed,
          'Себестоимость': r.total_cost,
          'ABC класс': r.abc_class,
          'Доля накопительная %': Number(r.cumulative_percentage?.toFixed?.(2) ?? r.cumulative_percentage),
        })),
      });
    }

    if (activeTab === 'time' && timeData?.hourlyAnalysis?.length) {
      sheets.push({
        name: 'Часы',
        rows: timeData.hourlyAnalysis.map((r) => ({
          Час: r.hour,
          'Заказов': r.orders_count,
          'Выручка': r.total_revenue,
          'Средний чек': r.avg_order_value,
        })),
      });
    }

    if (activeTab === 'company' && companyReportData) {
      sheets.push({
        name: 'Отчётность фирмы',
        rows: companyReportData.monthly_statement.map((m) => ({
          Месяц: m.month,
          Заказов: m.orders,
          Выручка: m.revenue,
          Оплачено: m.paid,
          Расходы: m.expenses_total,
          'Прибыль (P&L)': m.net_profit,
          'Cash Flow': m.cash_flow_net,
          'Маржа %': m.margin_pct != null ? Number(m.margin_pct.toFixed(1)) : '-',
          'Накопленная прибыль': m.cumulative_profit,
        })),
      });
    }

    if ((activeTab === 'locations' || activeTab === 'pnl') && locationProfitabilityData?.locations?.length) {
      sheets.push({
        name: 'Потоки по точкам',
        rows: locationProfitabilityData.locations.map((r) => ({
          Точка: r.name,
          'X1 Свои (выручка)': r.own_local.revenue,
          'X1 Свои (зак.)': r.own_local.orders,
          'X2 Отданы др. точке': r.own_transferred_out.revenue,
          'Y Переданы сюда': r.transferred_in.revenue,
          'Z Онлайн-выдача': r.online_pickup.revenue,
          'Трафик точки (X1+X2)': r.origin_total.revenue,
          'Исполнение (X1+Y+Z)': r.fulfillment_total.revenue,
          'Оплачено касса': r.payments.cash,
          'Оплачено онлайн': r.payments.online,
          'Оплачено счёт': r.payments.invoice,
          'Долг': r.payments.debt,
          'Расходы всего': r.expenses.total,
          'ОПEX / аренда': r.expenses.opex,
          'ФОТ': r.expenses.payroll,
          'Налоги': r.expenses.tax,
          'P&L адреса': r.pnl.as_sales_point,
          'P&L площадки': r.pnl.as_production,
        })),
      });
      if (locationProfitabilityData.transfer_matrix.length > 0) {
        sheets.push({
          name: 'Передачи между точками',
          rows: locationProfitabilityData.transfer_matrix.map((t) => ({
            Откуда: t.from_name,
            Куда: t.to_name,
            Заказов: t.orders,
            Выручка: t.revenue,
          })),
        });
      }
    }

    return sheets.filter((s) => s.rows.length > 0);
  };

  const handleExportXlsx = async () => {
    setIsExportingXlsx(true);
    try {
      const XLSX = await import('xlsx');
      const workbook = XLSX.utils.book_new();
      const sheets = buildXlsxSheets();
      sheets.forEach((sheet) => {
        const ws = XLSX.utils.json_to_sheet(sheet.rows);
        XLSX.utils.book_append_sheet(workbook, ws, sheet.name.slice(0, 31));
      });
      const datePart = new Date().toISOString().slice(0, 10);
      XLSX.writeFile(workbook, `analytics-${activeTab}-${datePart}.xlsx`);
    } finally {
      setIsExportingXlsx(false);
    }
  };

  return (
    <div className="reports-page">
      {/* Header */}
      <div className="reports-header">
        <div className="reports-header-top">
        <div className="reports-header-left">
          <Button variant="secondary" size="sm" onClick={handleBack}>
            ← Назад
          </Button>
          <div className="reports-title-row">
            <AppIcon name="chart-bar" size="lg" circle />
            <div>
              <h1 className="reports-header-title">Расширенная аналитика</h1>
              <p className="reports-header-description">Продукты, финансы, менеджеры, материалы, время</p>
            </div>
          </div>
        </div>
        <div className="reports-header-actions">
          <div className="reports-user-info">
            Аналитика за период
          </div>
          <div className="reports-auto-refresh">
            <label className="reports-auto-refresh__toggle">
              <input
                type="checkbox"
                checked={autoRefreshEnabled}
                onChange={(e) => setAutoRefreshEnabled(e.target.checked)}
              />
              Auto-refresh
            </label>
            <select
              className="reports-filter-input"
              value={autoRefreshSeconds}
              onChange={(e) => setAutoRefreshSeconds(Number(e.target.value))}
              disabled={!autoRefreshEnabled}
              style={{ minWidth: 100 }}
            >
              <option value={30}>30 сек</option>
              <option value={60}>60 сек</option>
              <option value={120}>120 сек</option>
            </select>
          </div>
          <Button variant="secondary" size="sm" onClick={() => window.print()}>
            <AppIcon name="printer" size="xs" /> Печать
          </Button>
          <Button variant="secondary" size="sm" onClick={handleExportJSON}>
            <AppIcon name="download" size="xs" /> Экспорт JSON
          </Button>
          <Button
            variant="secondary"
            size="sm"
            onClick={handleExportXlsx}
            disabled={isExportingXlsx}
          >
            {isExportingXlsx ? 'Экспорт...' : <><AppIcon name="chart-bar" size="xs" /> Экспорт XLSX</>}
          </Button>
          <Button variant="primary" size="sm" onClick={() => { void refreshAnalytics(); void loadYearlyRevenue(departmentId); }} disabled={isLoading}>
            {isLoading ? 'Загрузка…' : <><AppIcon name="refresh" size="xs" /> Обновить</>}
          </Button>
        </div>
        </div>

        {/* Filters — в самом верху страницы */}
        <div className="reports-filters" style={{ marginTop: 12, marginBottom: 12 }}>
          <div className="reports-filters__row">
            <div className="reports-filter-group">
              <label className="reports-filter-label">Период</label>
              <select
                value={period}
                onChange={(e) => handlePeriodChange(Number(e.target.value))}
                className="reports-filter-input"
              >
                <option value={7}>7 дней</option>
                <option value={14}>14 дней</option>
                <option value={30}>30 дней</option>
                <option value={60}>60 дней</option>
                <option value={90}>90 дней</option>
              </select>
            </div>
            <div className="reports-filter-group">
              <label className="reports-filter-label">Диапазон дат</label>
              <div className="reports-filter-dates">
                <button
                  type="button"
                  onClick={() => shiftCalendarMonth(-1)}
                  className="reports-filter-reset"
                  title="Переключить на 1 календарный месяц назад"
                >
                  ← Предыдущий месяц
                </button>
                <input
                  type="date"
                  value={dateFrom ?? ''}
                  onChange={(e) => handleDateRangeChange(e.target.value, dateTo ?? '')}
                  className="reports-filter-input"
                />
                <span className="reports-filter-sep">—</span>
                <input
                  type="date"
                  value={dateTo ?? ''}
                  onChange={(e) => handleDateRangeChange(dateFrom ?? '', e.target.value)}
                  className="reports-filter-input"
                />
                <button
                  type="button"
                  onClick={() => shiftCalendarMonth(1)}
                  className="reports-filter-reset"
                  title="Переключить на 1 календарный месяц вперёд"
                >
                  →
                </button>
                {(dateFrom || dateTo) && (
                  <button type="button" onClick={clearDateRange} className="reports-filter-reset">
                    Сбросить
                  </button>
                )}
              </div>
            </div>
            <div className="reports-filter-group">
              <label className="reports-filter-label">Департамент / точка</label>
              <select
                value={departmentId ?? ''}
                onChange={(e) => handleDepartmentChange(e.target.value === '' ? '' : Number(e.target.value))}
                className="reports-filter-input"
              >
                <option value="">Все точки</option>
                {departments.map(d => (
                  <option key={d.id} value={d.id}>{d.name}</option>
                ))}
              </select>
            </div>
            {activeTab === 'pnl' && (
              <div className="reports-filter-group">
                <label className="reports-filter-label">P&L опции</label>
                <div className="reports-auto-refresh">
                  <label className="reports-auto-refresh__toggle">
                    <input
                      type="checkbox"
                      checked={includePayroll}
                      onChange={(e) => handlePnLToggle({ includePayroll: e.target.checked })}
                    />
                    ФОТ
                  </label>
                  <label className="reports-auto-refresh__toggle">
                    <input
                      type="checkbox"
                      checked={includeCogs}
                      onChange={(e) => handlePnLToggle({ includeCogs: e.target.checked })}
                    />
                    Себестоимость
                  </label>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Статистика */}
        <div className="reports-stats">
          <div
            className="reports-stat-card reports-stat-card--clickable"
            onClick={() =>void loadDrilldownOrders('all', 'Все заказы за период')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') void loadDrilldownOrders('all', 'Все заказы за период'); }}
          >
            <div className="reports-stat-value">
              {totalStats.totalOrders}
            </div>
            <div className="reports-stat-label">Всего заказов</div>
          </div>
          <div
            className="reports-stat-card reports-stat-card--clickable"
            onClick={() =>void loadDrilldownOrders('revenue', 'Заказы в выручке')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') void loadDrilldownOrders('revenue', 'Заказы в выручке'); }}
          >
            <div className="reports-stat-value">
              <MoneyAmount value={totalStats.totalRevenue} decimals={0} />
            </div>
            <div className="reports-stat-label">Общая выручка</div>
          </div>
          <div className="reports-stat-card reports-stat-card--expenses">
            <div className="reports-stat-value reports-stat-value--expenses">
              <MoneyAmount value={expensesFact} decimals={0} />
            </div>
            <div className="reports-stat-label">Расходы</div>
            <div className="reports-stat-sub">
              Чистыми:{' '}
              <MoneyAmount value={netAfterExpenses} decimals={0} />
            </div>
          </div>
          <div
            className="reports-stat-card reports-stat-card--clickable reports-stat-card--yearly"
            onClick={() =>{
              const now = new Date();
              const yearTo = now.toISOString().slice(0, 10);
              const yearFrom = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate() + 1).toISOString().slice(0, 10);
              void loadDrilldownOrders('revenue', 'Выручка за последние 12 месяцев', undefined, 0, yearFrom, yearTo);
            }}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                const now = new Date();
                const yearTo = now.toISOString().slice(0, 10);
                const yearFrom = new Date(now.getFullYear() - 1, now.getMonth(), now.getDate() + 1).toISOString().slice(0, 10);
                void loadDrilldownOrders('revenue', 'Выручка за последние 12 месяцев', undefined, 0, yearFrom, yearTo);
              }
            }}
          >
            <div className="reports-stat-value">
              {yearlyRevenueLoading
                ? '…'
                : yearlyRevenue
                  ? <MoneyAmount value={yearlyRevenue.total_revenue} />
                  : '—'}
            </div>
            <div className="reports-stat-label">Выручка за 12 мес.</div>
            {yearlyRevenue && yearlyRevenue.by_month.length > 0 && (
              <div className="reports-stat-yearly-months">
                {yearlyRevenue.by_month.slice(-6).map((m) => (
                  <span key={m.month} className="reports-stat-yearly-month">
                    <span className="reports-stat-yearly-month__label">{m.month.slice(5)}</span>
                    <span className="reports-stat-yearly-month__val">{Number(m.revenue || 0).toLocaleString('ru-RU', { maximumFractionDigits: 0 })}</span>
                  </span>
                ))}
              </div>
            )}
          </div>
          <div
            className="reports-stat-card reports-stat-card--clickable"
            onClick={() =>void loadDrilldownOrders('pending_payment', 'Неоплаченные заказы')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') void loadDrilldownOrders('pending_payment', 'Неоплаченные заказы'); }}
          >
            <div className="reports-stat-value">
              {pendingOrdersCount}
            </div>
            <div className="reports-stat-label">
              Неоплаченные заказы {pendingOrdersAmount > 0 ? <> (<MoneyAmount value={pendingOrdersAmount} decimals={0} />)</> : ''}
            </div>
          </div>
          <div className="reports-stat-card">
            <div className="reports-stat-value">
              {totalStats.uniqueUsers}
            </div>
            <div className="reports-stat-label">Активных менеджеров</div>
          </div>
          <div className="reports-stat-card">
            <div className="reports-stat-value">
              {totalStats.reportsCount}
            </div>
            <div className="reports-stat-label">Продуктов в анализе</div>
          </div>
          <div className="reports-stat-card">
            <div className="reports-stat-value">
              {ordersPlan > 0 ? `${ordersFact}/${ordersPlan}` : `${ordersFact}`}
            </div>
            <div className="reports-stat-label">
              План/факт заказов {ordersPlanPercent != null ? `(${ordersPlanPercent.toFixed(1)}%)` : '(план не задан)'}
            </div>
          </div>
          <div className="reports-stat-card">
            <div className="reports-stat-value">
              {revenuePlan > 0
                ? `${revenueFact.toLocaleString('ru-RU')} / ${revenuePlan.toLocaleString('ru-RU')}`
                : `${revenueFact.toLocaleString('ru-RU')}`}
            </div>
            <div className="reports-stat-label">
              План/факт выручки {revenuePlanPercent != null ? `(${revenuePlanPercent.toFixed(1)}%)` : '(план не задан)'}
            </div>
          </div>
          <div
            className="reports-stat-card reports-stat-card--clickable"
            onClick={() =>void loadDrilldownOrders('paid', 'Оплаченные заказы (по предоплате)')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') void loadDrilldownOrders('paid', 'Оплаченные заказы (по предоплате)'); }}
          >
            <div className="reports-stat-value">
              {paidFromCreatedPercent != null ? `${paidFromCreatedPercent.toFixed(1)}%` : '—'}
            </div>
            <div className="reports-stat-label">
              Конверсия создано → оплачено ({totalPaid}/{totalCreated})
            </div>
          </div>
          <div
            className="reports-stat-card reports-stat-card--clickable"
            onClick={() =>void loadDrilldownOrders('completed', 'Выданные заказы')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') void loadDrilldownOrders('completed', 'Выданные заказы'); }}
          >
            <div className="reports-stat-value">
              {completedFromPaidPercent != null ? `${completedFromPaidPercent.toFixed(1)}%` : '—'}
            </div>
            <div className="reports-stat-label">
              Конверсия оплачено → выдано ({totalCompleted}/{totalPaid})
            </div>
          </div>
          <div
            className="reports-stat-card reports-stat-card--clickable"
            onClick={() =>void loadDrilldownOrders('completed', 'Сквозная конверсия: выданные заказы')}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') void loadDrilldownOrders('completed', 'Сквозная конверсия: выданные заказы'); }}
          >
            <div className="reports-stat-value">
              {completedFromCreatedPercent != null ? `${completedFromCreatedPercent.toFixed(1)}%` : '—'}
            </div>
            <div className="reports-stat-label">
              Сквозная конверсия создано → выдано
            </div>
          </div>
          <div className="reports-stat-card">
            <div className="reports-stat-value">
              <MoneyAmount value={avgCheckCurrent} />
            </div>
            <div className="reports-stat-label">
              Средний чек за период
            </div>
          </div>
          <div className="reports-stat-card">
            <div className="reports-stat-value">
              {avgCheckTrendPercent != null ? `${avgCheckTrendPercent.toFixed(1)}%` : '—'}
            </div>
            <div className="reports-stat-label">
              Динамика среднего чека к прошлому периоду
            </div>
          </div>
        </div>

        <section className="reports-revenue-forecast">
          <div className="reports-revenue-forecast__head">
            <h3>Прогноз выручки</h3>
            <span>текущий месяц</span>
          </div>
          {yearlyRevenueLoading && !yearlyRevenue ? (
            <div className="reports-user-info">Считаем выручку месяца…</div>
          ) : (
            <>
              <div className="reports-revenue-forecast__metrics">
                <div>
                  <div className="reports-revenue-forecast__label">Уже в выручке</div>
                  <div className="reports-revenue-forecast__value">
                    <MoneyAmount value={revenueForecast.revenueSoFar} decimals={0} />
                  </div>
                </div>
                <div>
                  <div className="reports-revenue-forecast__label">Прогноз месяца</div>
                  <div className="reports-revenue-forecast__value">
                    <MoneyAmount value={revenueForecast.forecast} decimals={0} />
                  </div>
                  <div className="reports-revenue-forecast__note">
                    Готовность {revenueForecast.monthProgressPercent.toFixed(0)}%
                  </div>
                </div>
              </div>
              <p className="reports-revenue-forecast__caption">
                Считается так же, как прогноз фонда зарплаты: выручка текущего месяца делится на долю прошедших дней.
                Столбцы — факт за 12 месяцев, высота от нуля.
              </p>
              <EarningsBarChart items={revenueForecast.chart} highlightMonth={revenueForecast.currentMonth} />
            </>
          )}
        </section>

        <div className="reports-alerts">
          {alerts.map((alert, idx) => (
            <button
              key={`${alert.title}-${idx}`}
              type="button"
              className={`reports-alert reports-alert--${alert.level} ${alert.tab ? 'reports-alert--clickable' : ''}`}
              onClick={() =>handleAlertNavigate(alert.tab)}
              disabled={!alert.tab}
              title={alert.tab ? 'Открыть связанную аналитику' : undefined}
            >
              <div className="reports-alert__title">{alert.title}</div>
              <div className="reports-alert__description">{alert.description}</div>
            </button>
          ))}
        </div>

        <div className="reports-reasons">
          <div className="reports-thresholds__title">Причины отмен и задержек</div>
          {reasonStatsLoading ? (
            <div className="reports-user-info">Загрузка причин...</div>
          ) : (
            <div className="reports-reasons__grid">
              <div className="reports-reasons__col">
                <div className="reports-reasons__col-title">
                  Отмены (всего: {orderReasonStats.cancellation_total})
                </div>
                {orderReasonStats.cancellation_reasons.map((row) => (
                  <button
                    key={`cancel-${row.reason_code}`}
                    type="button"
                    className="reports-reason-item"
                    onClick={() =>void loadDrilldownOrders('cancelled', `Отмены: ${row.reason}`, row.reason_code)}
                    title="Открыть список заказов по причине"
                  >
                    <span>{row.reason}</span>
                    <span>{row.count} ({row.percent.toFixed(1)}%)</span>
                  </button>
                ))}
                {orderReasonStats.cancellation_reasons.length === 0 && (
                  <div className="reports-user-info">Нет данных по отменам</div>
                )}
              </div>
              <div className="reports-reasons__col">
                <div className="reports-reasons__col-title">
                  Задержки (всего: {orderReasonStats.delayed_total})
                </div>
                {orderReasonStats.delay_reasons.map((row) => (
                  <button
                    key={`delay-${row.reason_code}`}
                    type="button"
                    className="reports-reason-item"
                    onClick={() =>void loadDrilldownOrders('all', `Задержки: ${row.reason}`, row.reason_code)}
                    title="Открыть список заказов по причине"
                  >
                    <span>{row.reason}</span>
                    <span>{row.count} ({row.percent.toFixed(1)}%)</span>
                  </button>
                ))}
                {orderReasonStats.delay_reasons.length === 0 && (
                  <div className="reports-user-info">Нет данных по задержкам</div>
                )}
              </div>
            </div>
          )}
          {orderReasonStats.notes && (
            <div className="reports-user-info" style={{ marginTop: 8 }}>
              {orderReasonStats.notes}
            </div>
          )}
        </div>

        <div className="reports-reasons">
          <div className="reports-thresholds__title">Справочник причин (редактируемый)</div>
          <div className="reports-reasons__grid">
            <label className="reports-thresholds__item">
              Удаление/отмена заказа (по 1 на строку)
              <textarea
                className="reports-filter-input"
                rows={5}
                value={reasonPresetsDraft.delete}
                onChange={(e) => setReasonPresetsDraft((prev) => ({ ...prev, delete: e.target.value }))}
                style={{ minHeight: 120 }}
              />
            </label>
            <label className="reports-thresholds__item">
              Отмена через статус (по 1 на строку)
              <textarea
                className="reports-filter-input"
                rows={5}
                value={reasonPresetsDraft.status_cancel}
                onChange={(e) => setReasonPresetsDraft((prev) => ({ ...prev, status_cancel: e.target.value }))}
                style={{ minHeight: 120 }}
              />
            </label>
            <label className="reports-thresholds__item">
              Отмена онлайн-заказа (по 1 на строку)
              <textarea
                className="reports-filter-input"
                rows={5}
                value={reasonPresetsDraft.online_cancel}
                onChange={(e) => setReasonPresetsDraft((prev) => ({ ...prev, online_cancel: e.target.value }))}
                style={{ minHeight: 120 }}
              />
            </label>
          </div>
          <div className="reports-thresholds__actions">
            <button
              type="button"
              className="reports-action-btn reports-export-btn"
              onClick={saveReasonPresets}
              disabled={reasonPresetsSaving}
              title="Сохранить справочник причин в backend"
            >
              {reasonPresetsSaving ? 'Сохранение...' : 'Сохранить справочник причин'}
            </button>
          </div>
        </div>

        <div className="reports-thresholds">
          <div className="reports-thresholds__title">
            Пороги тревог и планы {selectedDepartmentName ? `(департамент: ${selectedDepartmentName})` : '(общие для всех департаментов)'}
          </div>
          <div className="reports-thresholds__grid">
            <label className="reports-thresholds__item">
              Отмены warn (%)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={alertThresholds.cancellationWarn}
                onChange={(e) => {
                  setAlertThresholds((prev) => ({ ...prev, cancellationWarn: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              Отмены critical (%)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={alertThresholds.cancellationCritical}
                onChange={(e) => {
                  setAlertThresholds((prev) => ({ ...prev, cancellationCritical: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              Pending warn (%)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={alertThresholds.pendingWarn}
                onChange={(e) => {
                  setAlertThresholds((prev) => ({ ...prev, pendingWarn: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              Pending critical (%)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={alertThresholds.pendingCritical}
                onChange={(e) => {
                  setAlertThresholds((prev) => ({ ...prev, pendingCritical: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              SLA warn (часы)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={alertThresholds.slaWarnHours}
                onChange={(e) => {
                  setAlertThresholds((prev) => ({ ...prev, slaWarnHours: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              SLA critical (часы)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={alertThresholds.slaCriticalHours}
                onChange={(e) => {
                  setAlertThresholds((prev) => ({ ...prev, slaCriticalHours: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              План заказов
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={planTargets.ordersPlan}
                onChange={(e) => {
                  setPlanTargets((prev) => ({ ...prev, ordersPlan: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
            <label className="reports-thresholds__item">
              План выручки (<BynSymbol />)
              <input
                type="number"
                min={0}
                className="reports-filter-input"
                value={planTargets.revenuePlan}
                onChange={(e) => {
                  setPlanTargets((prev) => ({ ...prev, revenuePlan: Number(e.target.value) || 0 }));
                  setSettingsDirty(true);
                }}
              />
            </label>
          </div>
          <div className="reports-thresholds__actions">
            <button
              type="button"
              className="reports-action-btn reports-export-btn"
              onClick={saveDashboardSettings}
              disabled={!settingsDirty || settingsSaving}
              title="Сохранить пороги тревог и планы в backend"
            >
              {settingsSaving ? 'Сохранение...' : 'Сохранить пороги и планы'}
            </button>
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="reports-tabs">
        {[
          { key: 'overview', label: 'Обзор', iconName: 'chart' as const },
          { key: 'company', label: 'Отчётность фирмы', iconName: 'chart-bar' as const },
          { key: 'locations', label: 'По точкам', iconName: 'building' as const },
          { key: 'pnl', label: 'P&L', iconName: 'chart-bar' as const },
          { key: 'managers', label: 'Менеджеры', iconName: 'users' as const },
          { key: 'materials', label: 'Материалы', iconName: 'package' as const },
          { key: 'time', label: 'Время', iconName: 'clock' as const }
        ].map(tab => (
          <button
            key={tab.key}
            onClick={() =>handleTabChange(tab.key as AnalyticsTab)}
            className={`reports-tab-btn ${activeTab === tab.key ? 'reports-tab-btn--active' : ''}`}
          >
            <AppIcon name={tab.iconName} size="xs" /> {tab.label}
          </button>
        ))}
      </div>

      {/* Content */}
      {hasData ? (
        <div className="reports-content">
          {activeTab === 'overview' && (
            <>
              {productData && <ProductAnalytics data={productData} />}
              {financialData && <FinancialAnalytics data={financialData} />}
              {orderStatusData && <OrderStatusAnalytics data={orderStatusData} />}
            </>
          )}
          {activeTab === 'managers' && managerData && <ManagerAnalytics data={managerData} />}
          {activeTab === 'materials' && (
            materialsData ? (
              <MaterialsAnalytics data={materialsData} />
            ) : (
              <div className="reports-empty">
                {isLoading ? 'Загрузка данных по материалам...' : (
                  <>
                    Не удалось загрузить отчёт по материалам.
                    <br />
                    <button type="button" onClick={refreshAnalytics} className="reports-filter-reset" style={{ marginTop: 12 }}>
                      Повторить загрузку
                    </button>
                  </>
                )}
              </div>
            )
          )}
          {activeTab === 'time' && timeData && <TimeAnalytics data={timeData} />}
          {activeTab === 'company' && (
            companyReportData ? (
              <CompanyFinancialReport data={companyReportData} />
            ) : (
              <div className="reports-empty">
                {isLoading ? 'Формируем отчётность компании...' : (
                  <>
                    <div>{loadError || 'Нет данных для отчётности'}</div>
                    <button
                      type="button"
                      onClick={() => void refreshAnalytics()}
                      className="reports-filter-reset"
                      style={{ marginTop: 12 }}
                    >
                      Повторить загрузку
                    </button>
                  </>
                )}
              </div>
            )
          )}
          {activeTab === 'locations' && (
            locationRevenueData || locationProfitabilityData ? (
              <LocationRevenueAnalytics data={locationRevenueData} profitability={locationProfitabilityData} />
            ) : (
              <div className="reports-empty">
                {isLoading ? 'Загрузка выручки по точкам...' : 'Нет данных по точкам'}
              </div>
            )
          )}
          {activeTab === 'pnl' && (
            pnlData || locationProfitabilityData ? (
              <PnLAnalytics
                data={pnlData}
                profitability={locationProfitabilityData}
                includePayroll={includePayroll}
                includeCogs={includeCogs}
              />
            ) : (
              <div className="reports-empty">
                {isLoading ? 'Загрузка P&L...' : 'Нет данных P&L'}
              </div>
            )
          )}
        </div>
      ) : (
        <div className="reports-empty">
          {isLoading ? 'Загрузка данных аналитики...' : 'Нет данных для отображения'}
        </div>
      )}

      {drilldownOpen && (
        <div className="reports-drilldown-overlay" onClick={() =>setDrilldownOpen(false)}>
          <div className="reports-drilldown-modal" onClick={(e) =>e.stopPropagation()}>
            <div className="reports-drilldown-header">
              <h3>{drilldownTitle}</h3>
              <Button variant="secondary" size="sm" type="button" onClick={() => setDrilldownOpen(false)}>Закрыть</Button>
            </div>
            <div className="reports-drilldown-controls">
              <label className="reports-thresholds__item">
                Фильтр статуса
                <select
                  className="reports-filter-input"
                  value={drilldownStatus}
                  onChange={(e) => void loadDrilldownOrders(e.target.value, undefined, drilldownReasonFilter || undefined, 0)}
                >
                  <option value="all">Все</option>
                  <option value="revenue">В выручке</option>
                  <option value="created">Создан</option>
                  <option value="completed">Выдан</option>
                  <option value="cancelled">Отменён</option>
                  <option value="paid">Оплаченные</option>
                  <option value="pending_payment">Ожидают оплату</option>
                </select>
              </label>
              <div className="reports-user-info">
                Всего заказов: <b>{drilldownSummary.total_orders}</b> • Общая сумма: <b><MoneyAmount value={Number(drilldownSummary.total_revenue || 0)} /></b>
              </div>
            </div>
            {drilldownSummary.total_orders > drilldownPageSize && (
              <div className="reports-drilldown-pagination">
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={drilldownOffset === 0 || drilldownLoading}
                  onClick={() => void loadDrilldownOrders(drilldownStatus, undefined, drilldownReasonFilter || undefined, Math.max(0, drilldownOffset - drilldownPageSize))}
                >
                  ← Назад
                </Button>
                <span className="reports-drilldown-pagination__info">
                  {drilldownOffset + 1}–{Math.min(drilldownOffset + drilldownPageSize, drilldownSummary.total_orders)} из {drilldownSummary.total_orders}
                </span>
                <Button
                  variant="secondary"
                  size="sm"
                  type="button"
                  disabled={drilldownOffset + drilldownPageSize >= drilldownSummary.total_orders || drilldownLoading}
                  onClick={() => void loadDrilldownOrders(drilldownStatus, undefined, drilldownReasonFilter || undefined, drilldownOffset + drilldownPageSize)}
                >
                  Вперёд →
                </Button>
              </div>
            )}
            <div className="reports-drilldown-table-wrap">
              {drilldownLoading ? (
                <div className="reports-user-info">Загрузка...</div>
              ) : (
                <table className="reports-drilldown-table">
                  <thead>
                    <tr>
                      <th>№</th>
                      <th>Дата</th>
                      <th>Статус</th>
                      <th>Статус оплаты</th>
                      <th>Оператор</th>
                      <th>Предоплата</th>
                      <th>Сумма заказа</th>
                    </tr>
                  </thead>
                  <tbody>
                    {drilldownOrders.map((order) => (
                      <tr key={order.id}>
                        <td>{order.number || `#${order.id}`}</td>
                        <td>{String(order.created_at || '').slice(0, 16).replace('T', ' ')}</td>
                        <td>
                          <OrderStamp
                            status={{
                              id: Number.isFinite(Number(order.status)) ? Number(order.status) : undefined,
                              name: order.status_name ? String(order.status_name) : undefined,
                            }}
                          />
                        </td>
                        <td>{order.prepayment_status_label ?? order.prepayment_status ?? '—'}</td>
                        <td>{order.user_name || '—'}</td>
                        <td><MoneyAmount value={Number(order.prepayment_amount || 0)} decimals={0} /></td>
                        <td><MoneyAmount value={Number(order.order_total || 0)} decimals={0} /></td>
                      </tr>
                    ))}
                    {drilldownOrders.length === 0 && (
                      <tr>
                        <td colSpan={7} style={{ textAlign: 'center', padding: 16 }}>Нет заказов по текущему фильтру</td>
                      </tr>
                    )}
                  </tbody>
                </table>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
