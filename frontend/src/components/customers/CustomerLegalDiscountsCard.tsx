import React, { useCallback, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import { Alert, Button, FormField, LoadingState } from '../common';
import { getCurrentUser, updateCustomer } from '../../api';
import {
  createContractPriceRule,
  createLegalDiscountProfile,
  deleteContractPriceRule,
  deleteLegalDiscountProfile,
  getContractPriceRules,
  getCustomerLegalDiscountSummary,
  getLegalCustomerGroups,
  getLegalDiscountProfiles,
  getLegalDiscountScales,
  updateLegalDiscountProfile,
} from '../../services/legalDiscountsApi';
import { getAllProducts, getProductCategories, type Product, type ProductCategory } from '../../services/products';
import { getPriceTypes } from '../../services/pricing';
import type { PriceType } from '../../types/pricing';
import type { Customer } from '../../types';
import type {
  ContractRuleKind,
  ContractRuleScopeType,
  CustomerLegalDiscountSummary,
  LegalContractPriceRule,
  LegalCustomerGroup,
  LegalDiscountProfile,
  LegalDiscountProfileStatus,
  LegalDiscountScale,
  MarginGuardMode,
  StackingMode,
} from '../../types/legalDiscounts';
import { getApiErrorMessage } from '../../utils/downloadBlob';
import './CustomerLegalDiscountsCard.css';

interface CustomerLegalDiscountsCardProps {
  customerId: number;
  customer: Customer;
  onCustomerUpdated?: (updated: Customer) => void;
}

function fmtByn(value: number): string {
  return new Intl.NumberFormat('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  }).format(value);
}

const PERIOD_LABELS: Record<string, string> = {
  calendar_quarter: 'квартал',
  calendar_month: 'месяц',
  rolling_30d: '30 дней',
  rolling_90d: '90 дней',
  year: 'год',
  all_time: 'всё время',
};

const SCOPE_LABELS: Record<ContractRuleScopeType, string> = {
  category: 'Категория',
  product: 'Продукт',
  product_subtype: 'Подтип продукта',
  service: 'Услуга',
};

const RULE_KIND_LABELS: Record<ContractRuleKind, string> = {
  percent_discount: 'Скидка %',
  fixed_unit_price: 'Фикс. цена за ед. (BYN)',
  price_type_override: 'Переопределение тарифа',
  exclude: 'Исключить из скидки',
};

interface ProfileFormState {
  contractNumber: string;
  contractDate: string;
  validFrom: string;
  validTo: string;
  status: LegalDiscountProfileStatus;
  baseDiscountPercent: string;
  stackingMode: StackingMode;
  maxTotalDiscountPercent: string;
  orderAmountScaleId: string;
  turnoverScaleId: string;
  excludeUrgent: boolean;
  excludeDesign: boolean;
  marginMode: '' | MarginGuardMode;
  minMarkupPercent: string;
  notes: string;
}

function formFromProfile(profile: LegalDiscountProfile | null): ProfileFormState {
  if (!profile) {
    return {
      contractNumber: '',
      contractDate: '',
      validFrom: '',
      validTo: '',
      status: 'active',
      baseDiscountPercent: '0',
      stackingMode: 'max',
      maxTotalDiscountPercent: '',
      orderAmountScaleId: '',
      turnoverScaleId: '',
      excludeUrgent: true,
      excludeDesign: true,
      marginMode: '',
      minMarkupPercent: '',
      notes: '',
    };
  }
  return {
    contractNumber: profile.contractNumber ?? '',
    contractDate: profile.contractDate ? profile.contractDate.slice(0, 10) : '',
    validFrom: profile.validFrom ? profile.validFrom.slice(0, 10) : '',
    validTo: profile.validTo ? profile.validTo.slice(0, 10) : '',
    status: profile.status,
    baseDiscountPercent: String(profile.baseDiscountPercent ?? 0),
    stackingMode: profile.stackingMode,
    maxTotalDiscountPercent:
      profile.maxTotalDiscountPercent == null ? '' : String(profile.maxTotalDiscountPercent),
    orderAmountScaleId: profile.orderAmountScaleId == null ? '' : String(profile.orderAmountScaleId),
    turnoverScaleId: profile.turnoverScaleId == null ? '' : String(profile.turnoverScaleId),
    excludeUrgent: profile.excludeUrgent,
    excludeDesign: profile.excludeDesign,
    marginMode: profile.marginMode ?? '',
    minMarkupPercent: profile.minMarkupPercent == null ? '' : String(profile.minMarkupPercent),
    notes: profile.notes ?? '',
  };
}

export const CustomerLegalDiscountsCard: React.FC<CustomerLegalDiscountsCardProps> = ({
  customerId,
  customer,
  onCustomerUpdated,
}) => {
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);
  const [canEdit, setCanEdit] = useState(false);

  const [summary, setSummary] = useState<CustomerLegalDiscountSummary | null>(null);
  const [groups, setGroups] = useState<LegalCustomerGroup[]>([]);
  const [scales, setScales] = useState<LegalDiscountScale[]>([]);
  const [ownProfile, setOwnProfile] = useState<LegalDiscountProfile | null>(null);
  const [contractRules, setContractRules] = useState<LegalContractPriceRule[]>([]);
  const [categories, setCategories] = useState<ProductCategory[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [priceTypes, setPriceTypes] = useState<PriceType[]>([]);
  const [ruleForm, setRuleForm] = useState<{
    scopeType: ContractRuleScopeType;
    scopeId: string;
    subtypeKey: string;
    ruleKind: ContractRuleKind;
    value: string;
    priceTypeKey: string;
    minQuantity: string;
    stackable: boolean;
    priority: string;
    notes: string;
  }>({
    scopeType: 'product',
    scopeId: '',
    subtypeKey: '',
    ruleKind: 'percent_discount',
    value: '10',
    priceTypeKey: 'standard',
    minQuantity: '',
    stackable: false,
    priority: '0',
    notes: '',
  });
  const [selectedGroupId, setSelectedGroupId] = useState<string>(
    customer.legal_group_id ? String(customer.legal_group_id) : '',
  );
  const [form, setForm] = useState<ProfileFormState>(() => formFromProfile(null));

  const loadAll = useCallback(async () => {
    try {
      setLoading(true);
      setError(null);
      const [summaryRes, groupsRes, scalesRes, profilesRes, cats, prods, pts] = await Promise.all([
        getCustomerLegalDiscountSummary(customerId),
        getLegalCustomerGroups(),
        getLegalDiscountScales(),
        getLegalDiscountProfiles({ customerId }),
        getProductCategories().catch(() => [] as ProductCategory[]),
        getAllProducts().catch(() => [] as Product[]),
        getPriceTypes(false).catch(() => [] as PriceType[]),
      ]);
      setSummary(summaryRes.data);
      setGroups(groupsRes.data);
      setScales(scalesRes.data);
      setCategories(cats);
      setProducts(prods);
      setPriceTypes(pts);
      const latestOwn = profilesRes.data.find((p) => p.customerId === customerId) ?? null;
      setOwnProfile(latestOwn);
      setForm(formFromProfile(latestOwn));
      setSelectedGroupId(summaryRes.data.legalGroup ? String(summaryRes.data.legalGroup.id) : '');
      if (latestOwn) {
        const rulesRes = await getContractPriceRules(latestOwn.id).catch(() => ({ data: [] as LegalContractPriceRule[] }));
        setContractRules(rulesRes.data);
      } else {
        setContractRules([]);
      }
    } catch (err) {
      setError(await getApiErrorMessage(err, 'Не удалось загрузить условия скидок юрлица'));
    } finally {
      setLoading(false);
    }
  }, [customerId]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    let cancelled = false;
    getCurrentUser()
      .then((res) => {
        if (cancelled) return;
        const role = res.data?.role;
        setCanEdit(role === 'admin' || role === 'manager');
      })
      .catch(() => {
        if (!cancelled) setCanEdit(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const flashSuccess = (msg: string) => {
    setSuccess(msg);
    setTimeout(() => setSuccess(null), 2500);
  };

  const handleSaveGroup = async () => {
    try {
      setBusy(true);
      setError(null);
      const groupId = selectedGroupId ? Number(selectedGroupId) : null;
      const res = await updateCustomer(customerId, { legal_group_id: groupId });
      onCustomerUpdated?.(res.data);
      await loadAll();
      flashSuccess('Группа компаний обновлена');
    } catch (err) {
      setError(await getApiErrorMessage(err, 'Не удалось сохранить группу компаний'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveProfile = async (e: React.FormEvent) => {
    e.preventDefault();
    try {
      setBusy(true);
      setError(null);
      const payload = {
        customerId,
        legalGroupId: null,
        contractNumber: form.contractNumber.trim() || null,
        contractDate: form.contractDate || null,
        validFrom: form.validFrom || null,
        validTo: form.validTo || null,
        status: form.status,
        baseDiscountPercent: Number(form.baseDiscountPercent.replace(',', '.')) || 0,
        stackingMode: form.stackingMode,
        maxTotalDiscountPercent:
          form.maxTotalDiscountPercent.trim() === ''
            ? null
            : Number(form.maxTotalDiscountPercent.replace(',', '.')),
        orderAmountScaleId: form.orderAmountScaleId ? Number(form.orderAmountScaleId) : null,
        turnoverScaleId: form.turnoverScaleId ? Number(form.turnoverScaleId) : null,
        excludeUrgent: form.excludeUrgent,
        excludeDesign: form.excludeDesign,
        marginMode: form.marginMode === '' ? null : form.marginMode,
        minMarkupPercent:
          form.minMarkupPercent.trim() === ''
            ? null
            : Number(form.minMarkupPercent.replace(',', '.')),
        notes: form.notes.trim() || null,
      };
      if (ownProfile) {
        await updateLegalDiscountProfile(ownProfile.id, payload);
        flashSuccess('Индивидуальный договор обновлён');
      } else {
        await createLegalDiscountProfile(payload);
        flashSuccess('Индивидуальный договор создан');
      }
      await loadAll();
    } catch (err) {
      setError(await getApiErrorMessage(err, 'Не удалось сохранить профиль скидок'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteProfile = async () => {
    if (!ownProfile) return;
    if (!window.confirm('Удалить индивидуальный профиль скидок этого клиента?')) return;
    try {
      setBusy(true);
      setError(null);
      await deleteLegalDiscountProfile(ownProfile.id);
      await loadAll();
      flashSuccess('Индивидуальный профиль удалён');
    } catch (err) {
      setError(await getApiErrorMessage(err, 'Не удалось удалить профиль скидок'));
    } finally {
      setBusy(false);
    }
  };

  const handleAddContractRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!ownProfile) return;
    const scopeIdNum = Number(ruleForm.scopeId);
    if (!Number.isInteger(scopeIdNum) || scopeIdNum <= 0) {
      setError('Выберите категорию, продукт или укажите корректный ID');
      return;
    }
    try {
      setBusy(true);
      setError(null);
      await createContractPriceRule(ownProfile.id, {
        scopeType: ruleForm.scopeType,
        scopeId: scopeIdNum,
        subtypeKey: ruleForm.scopeType === 'product_subtype' ? ruleForm.subtypeKey.trim() || null : null,
        ruleKind: ruleForm.ruleKind,
        value:
          ruleForm.ruleKind === 'percent_discount' || ruleForm.ruleKind === 'fixed_unit_price'
            ? Number(ruleForm.value.replace(',', '.'))
            : null,
        priceTypeKey: ruleForm.ruleKind === 'price_type_override' ? ruleForm.priceTypeKey : null,
        minQuantity: ruleForm.minQuantity.trim() === '' ? null : Number(ruleForm.minQuantity),
        stackable: ruleForm.stackable,
        priority: Number(ruleForm.priority) || 0,
        isActive: true,
        notes: ruleForm.notes.trim() || null,
      });
      await loadAll();
      flashSuccess('Правило договора добавлено');
    } catch (err) {
      setError(await getApiErrorMessage(err, 'Не удалось добавить правило договора'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteContractRule = async (ruleId: number) => {
    if (!window.confirm('Удалить это правило договора?')) return;
    try {
      setBusy(true);
      setError(null);
      await deleteContractPriceRule(ruleId);
      await loadAll();
      flashSuccess('Правило договора удалено');
    } catch (err) {
      setError(await getApiErrorMessage(err, 'Не удалось удалить правило договора'));
    } finally {
      setBusy(false);
    }
  };

  const describeRuleTarget = (rule: LegalContractPriceRule): string => {
    if (rule.scopeType === 'category') {
      const cat = categories.find((c) => c.id === rule.scopeId);
      return cat ? cat.name : `Категория #${rule.scopeId}`;
    }
    if (rule.scopeType === 'product' || rule.scopeType === 'product_subtype') {
      const prod = products.find((p) => p.id === rule.scopeId);
      const base = prod ? prod.name : `Продукт #${rule.scopeId}`;
      return rule.subtypeKey ? `${base} / ${rule.subtypeKey}` : base;
    }
    return `Услуга #${rule.scopeId}`;
  };

  if (loading) {
    return <LoadingState message="Загрузка условий скидок..." />;
  }

  const snap = summary?.turnoverSnapshot ?? null;
  const currentTier = summary?.currentTurnoverTier ?? null;
  const nextTier = summary?.nextTurnoverTier ?? null;
  const progressValue =
    snap && nextTier && nextTier.minThreshold > 0
      ? Math.min(100, Math.round((snap.effectiveTurnover / nextTier.minThreshold) * 100))
      : currentTier
        ? 100
        : 0;

  const orderAmountScales = scales.filter((s) => s.scaleType === 'order_amount');
  const turnoverScales = scales.filter((s) => s.scaleType === 'cumulative_turnover');
  const inheritedGroupProfile =
    !ownProfile && summary?.activeProfile && summary.activeProfile.legalGroupId != null
      ? summary.activeProfile
      : null;

  return (
    <div className="customer-legal-discounts">
      {error && <Alert type="error">{error}</Alert>}
      {success && <Alert type="success">{success}</Alert>}

      <div className="customer-legal-discounts__card">
        <div className="customer-legal-discounts__header">
          <h4 className="customer-legal-discounts__title">Оборот и накопительная ступень</h4>
          <Link to="/adminpanel/pricing?tab=legal-discounts" className="customer-legal-discounts__hint">
            Управление шкалами и Margin Guard →
          </Link>
        </div>

        {snap && summary?.turnoverScale ? (
          <>
            <div className="customer-legal-discounts__summary">
              <div className="customer-legal-discounts__stat">
                <span className="customer-legal-discounts__stat-label">
                  Текущий {PERIOD_LABELS[snap.periodKind] ?? snap.periodKind}
                </span>
                <span className="customer-legal-discounts__stat-value">
                  {fmtByn(snap.currentPeriodTurnover)} BYN
                </span>
                <span className="customer-legal-discounts__stat-hint">
                  {snap.aggregatedGroupId ? 'Суммарно по холдингу' : 'По этому юрлицу'}
                </span>
              </div>
              <div className="customer-legal-discounts__stat">
                <span className="customer-legal-discounts__stat-label">Прошлый период (удержание)</span>
                <span className="customer-legal-discounts__stat-value">
                  {fmtByn(snap.previousPeriodTurnover)} BYN
                </span>
                <span className="customer-legal-discounts__stat-hint">
                  {snap.holdPreviousPeriod ? 'Удержание уровня включено' : 'Удержание выключено'}
                </span>
              </div>
              <div className="customer-legal-discounts__stat customer-legal-discounts__stat--accent">
                <span className="customer-legal-discounts__stat-label">Эффективный оборот</span>
                <span className="customer-legal-discounts__stat-value">
                  {fmtByn(snap.effectiveTurnover)} BYN
                </span>
                <span className="customer-legal-discounts__stat-hint">
                  Ступень: {currentTier ? `${currentTier.discountPercent}% (${currentTier.label || 'активна'})` : '0%'}
                </span>
              </div>
            </div>
            {nextTier ? (
              <div>
                <p className="customer-legal-discounts__hint">
                  До следующей ступени <strong>{nextTier.discountPercent}%</strong> (порог{' '}
                  {fmtByn(nextTier.minThreshold)} BYN) осталось{' '}
                  <strong>{fmtByn(summary.amountToNextTier ?? 0)} BYN</strong>.
                </p>
                <progress
                  className="customer-legal-discounts__progress"
                  value={progressValue}
                  max={100}
                />
              </div>
            ) : (
              <p className="customer-legal-discounts__hint">
                Достигнута максимальная ступень шкалы «{summary.turnoverScale.name}».
              </p>
            )}
          </>
        ) : (
          <p className="customer-legal-discounts__hint">
            Активная накопительная шкала не назначена. Активируйте шаблон в разделе{' '}
            <Link to="/adminpanel/pricing?tab=legal-discounts">Ценообразование → Скидки юрлиц</Link>{' '}
            или выберите шкалу в договоре ниже.
          </p>
        )}
      </div>

      <div className="customer-legal-discounts__card">
        <h4 className="customer-legal-discounts__title">Группа компаний (холдинг)</h4>
        <div className="customer-legal-discounts__row">
          <select
            className="form-control"
            style={{ maxWidth: 340 }}
            value={selectedGroupId}
            disabled={!canEdit}
            onChange={(e) => setSelectedGroupId(e.target.value)}
          >
            <option value="">Без группы (самостоятельное юрлицо)</option>
            {groups.map((g) => (
              <option key={g.id} value={g.id}>
                {g.name} ({g.aggregateTurnover ? 'общий оборот' : 'без суммирования'})
              </option>
            ))}
          </select>
          <Button
            variant="primary"
            size="sm"
            loading={busy}
            disabled={!canEdit}
            onClick={handleSaveGroup}
          >
            Сохранить группу
          </Button>
        </div>
        {inheritedGroupProfile && (
          <p className="customer-legal-discounts__hint">
            Сейчас наследуется договор холдинга
            {inheritedGroupProfile.contractNumber ? ` №${inheritedGroupProfile.contractNumber}` : ''}:{' '}
            <strong>{inheritedGroupProfile.baseDiscountPercent}%</strong>. Индивидуальный договор ниже имеет приоритет.
          </p>
        )}
      </div>

      <form className="customer-legal-discounts__card" onSubmit={handleSaveProfile}>
        <div className="customer-legal-discounts__header">
          <h4 className="customer-legal-discounts__title">
            {ownProfile ? 'Индивидуальный договор / профиль скидок' : 'Создать индивидуальный договор'}
          </h4>
          <div className="customer-legal-discounts__row">
            <Button type="submit" variant="success" size="sm" loading={busy} disabled={!canEdit}>
              {ownProfile ? 'Сохранить договор' : 'Создать договор'}
            </Button>
            {ownProfile && canEdit && (
              <Button variant="secondary" size="sm" loading={busy} onClick={handleDeleteProfile}>
                Удалить
              </Button>
            )}
          </div>
        </div>

        <div className="customer-legal-discounts__grid">
          <FormField label="Номер договора">
            <input
              className="form-control"
              disabled={!canEdit}
              value={form.contractNumber}
              onChange={(e) => setForm((p) => ({ ...p, contractNumber: e.target.value }))}
            />
          </FormField>
          <FormField label="Дата договора">
            <input
              type="date"
              className="form-control"
              disabled={!canEdit}
              value={form.contractDate}
              onChange={(e) => setForm((p) => ({ ...p, contractDate: e.target.value }))}
            />
          </FormField>
          <FormField label="Действует с">
            <input
              type="date"
              className="form-control"
              disabled={!canEdit}
              value={form.validFrom}
              onChange={(e) => setForm((p) => ({ ...p, validFrom: e.target.value }))}
            />
          </FormField>
          <FormField label="Действует по">
            <input
              type="date"
              className="form-control"
              disabled={!canEdit}
              value={form.validTo}
              onChange={(e) => setForm((p) => ({ ...p, validTo: e.target.value }))}
            />
          </FormField>
          <FormField label="Статус договора">
            <select
              className="form-control"
              disabled={!canEdit}
              value={form.status}
              onChange={(e) =>
                setForm((p) => ({ ...p, status: e.target.value as LegalDiscountProfileStatus }))
              }
            >
              <option value="active">Активен</option>
              <option value="draft">Черновик</option>
              <option value="suspended">Приостановлен</option>
              <option value="expired">Истёк</option>
            </select>
          </FormField>
          <FormField label="Базовая скидка по договору, %">
            <input
              type="number"
              className="form-control"
              min={0}
              max={100}
              step={0.5}
              disabled={!canEdit}
              value={form.baseDiscountPercent}
              onChange={(e) => setForm((p) => ({ ...p, baseDiscountPercent: e.target.value }))}
            />
          </FormField>
          <FormField label="Режим совмещения">
            <select
              className="form-control"
              disabled={!canEdit}
              value={form.stackingMode}
              onChange={(e) =>
                setForm((p) => ({ ...p, stackingMode: e.target.value as StackingMode }))
              }
            >
              <option value="max">Максимальная</option>
              <option value="cascade">Каскадная</option>
              <option value="exclusive">Эксклюзив договора</option>
            </select>
          </FormField>
          <FormField label="Потолок скидки (пусто = общий)">
            <input
              type="number"
              className="form-control"
              min={0}
              max={100}
              step={0.5}
              placeholder={`${summary?.globalSettings.maxDiscountPercent ?? 25}%`}
              disabled={!canEdit}
              value={form.maxTotalDiscountPercent}
              onChange={(e) => setForm((p) => ({ ...p, maxTotalDiscountPercent: e.target.value }))}
            />
          </FormField>
          <FormField label="Шкала суммы заказа">
            <select
              className="form-control"
              disabled={!canEdit}
              value={form.orderAmountScaleId}
              onChange={(e) => setForm((p) => ({ ...p, orderAmountScaleId: e.target.value }))}
            >
              <option value="">По умолчанию (активная)</option>
              {orderAmountScales.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} {s.isActive ? '' : '(неактивна)'}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Накопительная шкала">
            <select
              className="form-control"
              disabled={!canEdit}
              value={form.turnoverScaleId}
              onChange={(e) => setForm((p) => ({ ...p, turnoverScaleId: e.target.value }))}
            >
              <option value="">По умолчанию (активная)</option>
              {turnoverScales.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} {s.isActive ? '' : '(неактивна)'}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Margin Guard (пусто = общий)">
            <select
              className="form-control"
              disabled={!canEdit}
              value={form.marginMode}
              onChange={(e) =>
                setForm((p) => ({ ...p, marginMode: e.target.value as '' | MarginGuardMode }))
              }
            >
              <option value="">Общий ({summary?.globalSettings.marginMode ?? 'clamp'})</option>
              <option value="clamp">Обрезать до мин. маржи</option>
              <option value="require_approval">Обрезать + согласование</option>
              <option value="warn_only">Только предупреждать</option>
            </select>
          </FormField>
          <FormField label="Мин. наценка % (пусто = общая)">
            <input
              type="number"
              className="form-control"
              min={0}
              max={500}
              step={1}
              placeholder={`${summary?.globalSettings.minMarkupPercent ?? 30}%`}
              disabled={!canEdit}
              value={form.minMarkupPercent}
              onChange={(e) => setForm((p) => ({ ...p, minMarkupPercent: e.target.value }))}
            />
          </FormField>
        </div>

        <div className="customer-legal-discounts__row">
          <label className="customer-legal-discounts__checkbox">
            <input
              type="checkbox"
              disabled={!canEdit}
              checked={form.excludeUrgent}
              onChange={(e) => setForm((p) => ({ ...p, excludeUrgent: e.target.checked }))}
            />
            Исключать срочные (urgent)
          </label>
          <label className="customer-legal-discounts__checkbox">
            <input
              type="checkbox"
              disabled={!canEdit}
              checked={form.excludeDesign}
              onChange={(e) => setForm((p) => ({ ...p, excludeDesign: e.target.checked }))}
            />
            Исключать макеты и дизайн
          </label>
        </div>

        <FormField label="Комментарий к договору">
          <input
            className="form-control"
            disabled={!canEdit}
            value={form.notes}
            onChange={(e) => setForm((p) => ({ ...p, notes: e.target.value }))}
          />
        </FormField>
      </form>

      {ownProfile && (
        <div className="customer-legal-discounts__card">
          <h4 className="customer-legal-discounts__title">Спецпрайсы и исключения по договору</h4>
          {contractRules.length === 0 ? (
            <p className="customer-legal-discounts__hint">
              Индивидуальных правил по категориям или продуктам пока нет.
            </p>
          ) : (
            <div style={{ overflowX: 'auto' }}>
              <table className="legal-discounts-tab__tiers-table">
                <thead>
                  <tr>
                    <th>Область</th>
                    <th>Объект</th>
                    <th>Правило</th>
                    <th>Тираж</th>
                    <th>Совмещение</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {contractRules.map((rule) => (
                    <tr key={rule.id}>
                      <td>{SCOPE_LABELS[rule.scopeType]}</td>
                      <td>{describeRuleTarget(rule)}</td>
                      <td>
                        {RULE_KIND_LABELS[rule.ruleKind]}
                        {rule.ruleKind === 'percent_discount' && rule.value != null ? `: ${rule.value}%` : ''}
                        {rule.ruleKind === 'fixed_unit_price' && rule.value != null ? `: ${fmtByn(rule.value)} BYN` : ''}
                        {rule.ruleKind === 'price_type_override' && rule.priceTypeKey ? `: ${rule.priceTypeKey}` : ''}
                      </td>
                      <td>{rule.minQuantity != null ? `от ${rule.minQuantity}` : 'любой'}</td>
                      <td>{rule.stackable ? 'Суммируется' : 'Заменяет'}</td>
                      <td>
                        {canEdit && (
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busy}
                            onClick={() => handleDeleteContractRule(rule.id)}
                          >
                            Удалить
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {canEdit && (
            <form className="customer-legal-discounts__grid" onSubmit={handleAddContractRule}>
              <FormField label="Область">
                <select
                  className="form-control"
                  value={ruleForm.scopeType}
                  onChange={(e) =>
                    setRuleForm((p) => ({
                      ...p,
                      scopeType: e.target.value as ContractRuleScopeType,
                      scopeId: '',
                    }))
                  }
                >
                  {Object.entries(SCOPE_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>
              </FormField>

              <FormField label="Объект">
                {ruleForm.scopeType === 'category' ? (
                  <select
                    className="form-control"
                    value={ruleForm.scopeId}
                    onChange={(e) => setRuleForm((p) => ({ ...p, scopeId: e.target.value }))}
                  >
                    <option value="">Выберите категорию…</option>
                    {categories.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                ) : ruleForm.scopeType === 'product' || ruleForm.scopeType === 'product_subtype' ? (
                  <select
                    className="form-control"
                    value={ruleForm.scopeId}
                    onChange={(e) => setRuleForm((p) => ({ ...p, scopeId: e.target.value }))}
                  >
                    <option value="">Выберите продукт…</option>
                    {products.map((prod) => (
                      <option key={prod.id} value={prod.id}>
                        {prod.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    type="number"
                    className="form-control"
                    placeholder="ID услуги"
                    value={ruleForm.scopeId}
                    onChange={(e) => setRuleForm((p) => ({ ...p, scopeId: e.target.value }))}
                  />
                )}
              </FormField>

              {ruleForm.scopeType === 'product_subtype' && (
                <FormField label="Ключ подтипа">
                  <input
                    className="form-control"
                    placeholder="напр. premium_foil"
                    value={ruleForm.subtypeKey}
                    onChange={(e) => setRuleForm((p) => ({ ...p, subtypeKey: e.target.value }))}
                  />
                </FormField>
              )}

              <FormField label="Тип правила">
                <select
                  className="form-control"
                  value={ruleForm.ruleKind}
                  onChange={(e) =>
                    setRuleForm((p) => ({ ...p, ruleKind: e.target.value as ContractRuleKind }))
                  }
                >
                  {Object.entries(RULE_KIND_LABELS).map(([k, label]) => (
                    <option key={k} value={k}>
                      {label}
                    </option>
                  ))}
                </select>
              </FormField>

              {(ruleForm.ruleKind === 'percent_discount' || ruleForm.ruleKind === 'fixed_unit_price') && (
                <FormField
                  label={ruleForm.ruleKind === 'percent_discount' ? 'Скидка, %' : 'Цена за ед., BYN'}
                >
                  <input
                    type="number"
                    className="form-control"
                    min={0}
                    step="any"
                    value={ruleForm.value}
                    onChange={(e) => setRuleForm((p) => ({ ...p, value: e.target.value }))}
                  />
                </FormField>
              )}

              {ruleForm.ruleKind === 'price_type_override' && (
                <FormField label="Тариф">
                  <select
                    className="form-control"
                    value={ruleForm.priceTypeKey}
                    onChange={(e) => setRuleForm((p) => ({ ...p, priceTypeKey: e.target.value }))}
                  >
                    {priceTypes.map((pt) => (
                      <option key={pt.key} value={pt.key}>
                        {pt.name} ({pt.key})
                      </option>
                    ))}
                  </select>
                </FormField>
              )}

              <FormField label="Мин. тираж (опц.)">
                <input
                  type="number"
                  className="form-control"
                  min={1}
                  value={ruleForm.minQuantity}
                  onChange={(e) => setRuleForm((p) => ({ ...p, minQuantity: e.target.value }))}
                />
              </FormField>

              <div className="customer-legal-discounts__row" style={{ alignItems: 'end' }}>
                <label className="customer-legal-discounts__checkbox">
                  <input
                    type="checkbox"
                    checked={ruleForm.stackable}
                    onChange={(e) => setRuleForm((p) => ({ ...p, stackable: e.target.checked }))}
                  />
                  Суммировать
                </label>
                <Button type="submit" variant="primary" size="sm" loading={busy}>
                  + Добавить правило
                </Button>
              </div>
            </form>
          )}
        </div>
      )}
    </div>
  );
};
