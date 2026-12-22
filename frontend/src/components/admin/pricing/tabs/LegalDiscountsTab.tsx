import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Button, EmptyState, FormField, LoadingState } from '../../../common';
import { getCurrentUser } from '../../../../api';
import {
  createLegalCustomerGroup,
  createLegalDiscountProfile,
  createLegalDiscountScale,
  createLegalPromoRule,
  decideDiscountApprovalRequest,
  deleteDiscountRoleLimit,
  deleteLegalCustomerGroup,
  deleteLegalDiscountProfile,
  deleteLegalDiscountScale,
  deleteLegalPromoRule,
  getDiscountApprovalRequests,
  getDiscountRoleLimits,
  getLegalCustomerGroups,
  getLegalDiscountAuditLog,
  getLegalDiscountProfiles,
  getLegalDiscountScales,
  getLegalDiscountSettings,
  getLegalPromoRules,
  updateLegalCustomerGroup,
  updateLegalDiscountProfile,
  updateLegalDiscountScale,
  updateLegalDiscountSettings,
  updateLegalPromoRule,
  upsertDiscountRoleLimit,
  type LegalDiscountScalePayload,
  type LegalPromoRulePayload,
} from '../../../../services/legalDiscountsApi';
import type {
  DiscountApprovalRequest,
  DiscountApprovalStatus,
  DiscountRoleLimit,
  DiscountRoleLimitTargetType,
  LegalCustomerGroup,
  LegalDiscountAuditEntry,
  LegalDiscountGlobalSettings,
  LegalDiscountProfile,
  LegalDiscountScale,
  LegalPromoRule,
  MarginGuardMode,
  PromoRuleType,
  PromoStackingMode,
  ScaleType,
  StackingMode,
  TurnoverBasis,
  TurnoverPeriodKind,
} from '../../../../types/legalDiscounts';
import { getApiErrorMessage } from '../../../../utils/downloadBlob';
import './LegalDiscountsTab.css';

interface LegalDiscountsTabProps {
  searchTerm: string;
  onError: (msg: string | null) => void;
  onSuccess: (msg: string) => void;
}

type SubTab = 'approvals' | 'limits' | 'settings' | 'scales' | 'groups' | 'promos' | 'audit';

const APPROVAL_STATUS_LABELS: Record<DiscountApprovalStatus, string> = {
  pending: 'Ожидает',
  approved: 'Одобрена',
  rejected: 'Отклонена',
  cancelled: 'Отозвана',
  expired: 'Истекла',
};

const PROMO_TYPE_LABELS: Record<PromoRuleType, string> = {
  prepayment: 'Предоплата',
  promo_period: 'Акционный период',
  item_volume: 'Объём позиции',
  first_legal_order: 'Первый заказ юрлица',
};

const PROMO_STACK_LABELS: Record<PromoStackingMode, string> = {
  max: 'Максимальная',
  cascade: 'Каскадная',
  additive_on_top: 'Плюс поверх (+)',
  exclusive: 'Эксклюзив',
};

const AUDIT_ENTITY_LABELS: Record<string, string> = {
  settings: 'Настройки',
  group: 'Группа',
  scale: 'Шкала',
  profile: 'Договор',
  contract_rule: 'Спецправило',
  promo_rule: 'Акция',
  role_limit: 'Лимит роли',
  approval_request: 'Согласование',
  order_discount_lock: 'Замок заказа',
};

interface PromoFormState {
  id: number | null;
  name: string;
  code: string;
  ruleType: PromoRuleType;
  discountPercent: string;
  stackingMode: PromoStackingMode;
  minPrepaymentPercent: string;
  minOrderSubtotal: string;
  minQuantity: string;
  minItemSubtotal: string;
  validFrom: string;
  validTo: string;
  maxUses: string;
  priority: string;
  isActive: boolean;
  notes: string;
}

function emptyPromoForm(): PromoFormState {
  return {
    id: null,
    name: '',
    code: '',
    ruleType: 'prepayment',
    discountPercent: '5',
    stackingMode: 'additive_on_top',
    minPrepaymentPercent: '100',
    minOrderSubtotal: '',
    minQuantity: '',
    minItemSubtotal: '',
    validFrom: '',
    validTo: '',
    maxUses: '',
    priority: '0',
    isActive: true,
    notes: '',
  };
}

function promoToForm(p: LegalPromoRule): PromoFormState {
  return {
    id: p.id,
    name: p.name,
    code: p.code ?? '',
    ruleType: p.ruleType,
    discountPercent: String(p.discountPercent),
    stackingMode: p.stackingMode,
    minPrepaymentPercent:
      p.conditions?.minPrepaymentPercent != null ? String(p.conditions.minPrepaymentPercent) : '',
    minOrderSubtotal:
      p.conditions?.minOrderSubtotal != null ? String(p.conditions.minOrderSubtotal) : '',
    minQuantity: p.conditions?.minQuantity != null ? String(p.conditions.minQuantity) : '',
    minItemSubtotal:
      p.conditions?.minItemSubtotal != null ? String(p.conditions.minItemSubtotal) : '',
    validFrom: p.validFrom ? p.validFrom.slice(0, 10) : '',
    validTo: p.validTo ? p.validTo.slice(0, 10) : '',
    maxUses: p.maxUses != null ? String(p.maxUses) : '',
    priority: String(p.priority ?? 0),
    isActive: p.isActive,
    notes: p.notes ?? '',
  };
}

const STACKING_LABELS: Record<StackingMode, string> = {
  max: 'Максимальная (по умолчанию)',
  cascade: 'Каскадная (1 - ∏(1 - d))',
  exclusive: 'Эксклюзив договора',
};

const MARGIN_MODE_LABELS: Record<MarginGuardMode, string> = {
  clamp: 'Обрезать до мин. маржи',
  require_approval: 'Обрезать и требовать согласование',
  warn_only: 'Только предупреждать',
};

const PERIOD_LABELS: Record<TurnoverPeriodKind, string> = {
  calendar_quarter: 'Календарный квартал',
  calendar_month: 'Календарный месяц',
  rolling_30d: 'Скользящие 30 дней',
  rolling_90d: 'Скользящие 90 дней',
  year: 'Календарный год',
  all_time: 'За всё время',
};

const BASIS_LABELS: Record<TurnoverBasis, string> = {
  completed_or_paid: 'Выполненные или оплаченные (анти-абьюз)',
  paid_orders: 'Только оплаченные',
  completed_orders: 'Только выполненные',
  non_cancelled_orders: 'Все неотменённые (≥ Оформлен)',
};

interface TierDraft {
  minThreshold: string;
  maxThreshold: string;
  discountPercent: string;
  label: string;
}

interface ScaleFormState {
  id: number | null;
  name: string;
  scaleType: ScaleType;
  periodKind: TurnoverPeriodKind;
  holdPreviousPeriod: boolean;
  turnoverBasis: TurnoverBasis;
  isDefault: boolean;
  isActive: boolean;
  validFrom: string;
  validTo: string;
  notes: string;
  tiers: TierDraft[];
}

function emptyScaleForm(scaleType: ScaleType = 'order_amount'): ScaleFormState {
  return {
    id: null,
    name: '',
    scaleType,
    periodKind: 'calendar_quarter',
    holdPreviousPeriod: true,
    turnoverBasis: 'completed_or_paid',
    isDefault: false,
    isActive: true,
    validFrom: '',
    validTo: '',
    notes: '',
    tiers: [{ minThreshold: '1000', maxThreshold: '', discountPercent: '5', label: '' }],
  };
}

function scaleToForm(scale: LegalDiscountScale): ScaleFormState {
  return {
    id: scale.id,
    name: scale.name,
    scaleType: scale.scaleType,
    periodKind: scale.periodKind,
    holdPreviousPeriod: scale.holdPreviousPeriod,
    turnoverBasis: scale.turnoverBasis,
    isDefault: scale.isDefault,
    isActive: scale.isActive,
    validFrom: scale.validFrom ? scale.validFrom.slice(0, 10) : '',
    validTo: scale.validTo ? scale.validTo.slice(0, 10) : '',
    notes: scale.notes ?? '',
    tiers: scale.tiers.map((t) => ({
      minThreshold: String(t.minThreshold),
      maxThreshold: t.maxThreshold == null ? '' : String(t.maxThreshold),
      discountPercent: String(t.discountPercent),
      label: t.label ?? '',
    })),
  };
}

export const LegalDiscountsTab: React.FC<LegalDiscountsTabProps> = ({
  searchTerm,
  onError,
  onSuccess,
}) => {
  const [subTab, setSubTab] = useState<SubTab>('scales');
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [isAdmin, setIsAdmin] = useState(false);
  const [canManageGroups, setCanManageGroups] = useState(false);

  const [settings, setSettings] = useState<LegalDiscountGlobalSettings>({
    stackingMode: 'max',
    maxDiscountPercent: 25,
    minMarkupPercent: 30,
    marginMode: 'clamp',
  });
  const [scales, setScales] = useState<LegalDiscountScale[]>([]);
  const [groups, setGroups] = useState<LegalCustomerGroup[]>([]);
  const [groupProfiles, setGroupProfiles] = useState<LegalDiscountProfile[]>([]);
  const [promos, setPromos] = useState<LegalPromoRule[]>([]);
  const [auditEntries, setAuditEntries] = useState<LegalDiscountAuditEntry[]>([]);
  const [auditFilter, setAuditFilter] = useState('');
  const [promoForm, setPromoForm] = useState<PromoFormState | null>(null);
  const [approvals, setApprovals] = useState<DiscountApprovalRequest[]>([]);
  const [approvalFilter, setApprovalFilter] = useState<'' | DiscountApprovalStatus>('pending');
  const [approvalComments, setApprovalComments] = useState<Record<number, string>>({});
  const [roleLimits, setRoleLimits] = useState<DiscountRoleLimit[]>([]);
  const [limitForm, setLimitForm] = useState<{
    targetType: DiscountRoleLimitTargetType;
    targetKey: string;
    maxManualDiscountPercent: string;
    maxTotalDiscountPercent: string;
    canApprove: boolean;
    canUnlockOrderDiscount: boolean;
    notes: string;
  } | null>(null);

  const [scaleForm, setScaleForm] = useState<ScaleFormState | null>(null);
  const [groupForm, setGroupForm] = useState<{
    id: number | null;
    name: string;
    notes: string;
    aggregateTurnover: boolean;
  } | null>(null);
  const [groupProfileDraft, setGroupProfileDraft] = useState<{
    groupId: number;
    profileId: number | null;
    contractNumber: string;
    baseDiscountPercent: string;
    stackingMode: StackingMode;
    status: 'active' | 'draft' | 'suspended' | 'expired';
  } | null>(null);

  const loadAll = useCallback(async () => {
    try {
      setLoading(true);
      onError(null);
      const [settingsRes, scalesRes, groupsRes, profilesRes, promosRes, auditRes, approvalsRes, limitsRes] =
        await Promise.all([
          getLegalDiscountSettings(),
          getLegalDiscountScales(),
          getLegalCustomerGroups(),
          getLegalDiscountProfiles(),
          getLegalPromoRules(),
          getLegalDiscountAuditLog({ limit: 100 }),
          getDiscountApprovalRequests({ limit: 100 }),
          getDiscountRoleLimits(),
        ]);
      setSettings(settingsRes.data);
      setScales(scalesRes.data);
      setGroups(groupsRes.data);
      setGroupProfiles(profilesRes.data.filter((p) => p.legalGroupId != null && p.customerId == null));
      setPromos(promosRes.data);
      setAuditEntries(auditRes.data);
      setApprovals(approvalsRes.data);
      setRoleLimits(limitsRes.data);
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось загрузить настройки скидок юрлиц'));
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    void loadAll();
  }, [loadAll]);

  useEffect(() => {
    let cancelled = false;
    getCurrentUser()
      .then((res) => {
        if (cancelled) return;
        const role = res.data?.role;
        setIsAdmin(role === 'admin');
        setCanManageGroups(role === 'admin' || role === 'manager');
      })
      .catch(() => {
        if (!cancelled) {
          setIsAdmin(false);
          setCanManageGroups(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const query = searchTerm.trim().toLowerCase();
  const filteredScales = useMemo(
    () =>
      !query
        ? scales
        : scales.filter(
            (s) =>
              s.name.toLowerCase().includes(query) ||
              (s.notes ?? '').toLowerCase().includes(query) ||
              PERIOD_LABELS[s.periodKind].toLowerCase().includes(query),
          ),
    [scales, query],
  );
  const filteredGroups = useMemo(
    () =>
      !query
        ? groups
        : groups.filter(
            (g) => g.name.toLowerCase().includes(query) || (g.notes ?? '').toLowerCase().includes(query),
          ),
    [groups, query],
  );

  const handleSaveSettings = async () => {
    try {
      setBusy(true);
      onError(null);
      const res = await updateLegalDiscountSettings({
        stackingMode: settings.stackingMode,
        maxDiscountPercent: Number(settings.maxDiscountPercent),
        minMarkupPercent: Number(settings.minMarkupPercent),
        marginMode: settings.marginMode,
      });
      setSettings(res.data);
      onSuccess('Глобальные настройки скидок юрлиц сохранены');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось сохранить настройки'));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleScaleActive = async (scale: LegalDiscountScale) => {
    try {
      setBusy(true);
      onError(null);
      await updateLegalDiscountScale(scale.id, { isActive: !scale.isActive });
      await loadAll();
      onSuccess(scale.isActive ? `Шкала «${scale.name}» выключена` : `Шкала «${scale.name}» активирована`);
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось обновить статус шкалы'));
    } finally {
      setBusy(false);
    }
  };

  const handleSetDefaultScale = async (scale: LegalDiscountScale) => {
    try {
      setBusy(true);
      onError(null);
      await updateLegalDiscountScale(scale.id, { isDefault: true, isActive: true });
      await loadAll();
      onSuccess(`Шкала «${scale.name}» назначена по умолчанию`);
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось назначить шкалу по умолчанию'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveScale = async () => {
    if (!scaleForm) return;
    try {
      setBusy(true);
      onError(null);
      const tiers = scaleForm.tiers.map((t, index) => ({
        minThreshold: Number(t.minThreshold.replace(',', '.')),
        maxThreshold: t.maxThreshold.trim() === '' ? null : Number(t.maxThreshold.replace(',', '.')),
        discountPercent: Number(t.discountPercent.replace(',', '.')),
        label: t.label.trim() || null,
        sortOrder: index + 1,
      }));
      const payload: LegalDiscountScalePayload = {
        name: scaleForm.name.trim(),
        scaleType: scaleForm.scaleType,
        periodKind: scaleForm.periodKind,
        holdPreviousPeriod: scaleForm.holdPreviousPeriod,
        turnoverBasis: scaleForm.turnoverBasis,
        isDefault: scaleForm.isDefault,
        isActive: scaleForm.isActive,
        validFrom: scaleForm.validFrom || null,
        validTo: scaleForm.validTo || null,
        notes: scaleForm.notes.trim() || null,
        tiers,
      };
      if (scaleForm.id == null) {
        await createLegalDiscountScale(payload);
        onSuccess('Шкала скидок создана');
      } else {
        await updateLegalDiscountScale(scaleForm.id, payload);
        onSuccess('Шкала скидок обновлена');
      }
      setScaleForm(null);
      await loadAll();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось сохранить шкалу'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteScale = async (scale: LegalDiscountScale) => {
    if (!window.confirm(`Удалить шкалу «${scale.name}»?`)) return;
    try {
      setBusy(true);
      onError(null);
      await deleteLegalDiscountScale(scale.id);
      await loadAll();
      onSuccess('Шкала удалена');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось удалить шкалу'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGroup = async () => {
    if (!groupForm) return;
    try {
      setBusy(true);
      onError(null);
      if (groupForm.id == null) {
        await createLegalCustomerGroup({
          name: groupForm.name.trim(),
          notes: groupForm.notes.trim() || null,
          aggregateTurnover: groupForm.aggregateTurnover,
        });
        onSuccess('Группа компаний создана');
      } else {
        await updateLegalCustomerGroup(groupForm.id, {
          name: groupForm.name.trim(),
          notes: groupForm.notes.trim() || null,
          aggregateTurnover: groupForm.aggregateTurnover,
        });
        onSuccess('Группа компаний обновлена');
      }
      setGroupForm(null);
      await loadAll();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось сохранить группу компаний'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteGroup = async (group: LegalCustomerGroup) => {
    if (!window.confirm(`Удалить группу «${group.name}»? Клиенты будут отвязаны от группы.`)) return;
    try {
      setBusy(true);
      onError(null);
      await deleteLegalCustomerGroup(group.id);
      await loadAll();
      onSuccess('Группа удалена');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось удалить группу'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveGroupProfile = async () => {
    if (!groupProfileDraft) return;
    try {
      setBusy(true);
      onError(null);
      const payload = {
        legalGroupId: groupProfileDraft.groupId,
        customerId: null,
        contractNumber: groupProfileDraft.contractNumber.trim() || null,
        baseDiscountPercent: Number(groupProfileDraft.baseDiscountPercent.replace(',', '.')) || 0,
        stackingMode: groupProfileDraft.stackingMode,
        status: groupProfileDraft.status,
      };
      if (groupProfileDraft.profileId == null) {
        await createLegalDiscountProfile(payload);
        onSuccess('Групповой договор создан');
      } else {
        await updateLegalDiscountProfile(groupProfileDraft.profileId, payload);
        onSuccess('Групповой договор обновлён');
      }
      setGroupProfileDraft(null);
      await loadAll();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось сохранить групповой договор'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteGroupProfile = async (profileId: number) => {
    if (!window.confirm('Удалить групповой договор?')) return;
    try {
      setBusy(true);
      onError(null);
      await deleteLegalDiscountProfile(profileId);
      setGroupProfileDraft(null);
      await loadAll();
      onSuccess('Групповой договор удалён');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось удалить групповой договор'));
    } finally {
      setBusy(false);
    }
  };

  const handleSavePromo = async () => {
    if (!promoForm) return;
    try {
      setBusy(true);
      onError(null);
      const conditions: LegalPromoRulePayload['conditions'] = {};
      if (promoForm.minPrepaymentPercent.trim() !== '') {
        conditions.minPrepaymentPercent = Number(promoForm.minPrepaymentPercent.replace(',', '.'));
      }
      if (promoForm.minOrderSubtotal.trim() !== '') {
        conditions.minOrderSubtotal = Number(promoForm.minOrderSubtotal.replace(',', '.'));
      }
      if (promoForm.minQuantity.trim() !== '') {
        conditions.minQuantity = Number(promoForm.minQuantity);
      }
      if (promoForm.minItemSubtotal.trim() !== '') {
        conditions.minItemSubtotal = Number(promoForm.minItemSubtotal.replace(',', '.'));
      }
      const payload: LegalPromoRulePayload = {
        name: promoForm.name.trim(),
        code: promoForm.code.trim() || null,
        ruleType: promoForm.ruleType,
        discountPercent: Number(promoForm.discountPercent.replace(',', '.')) || 0,
        stackingMode: promoForm.stackingMode,
        priority: Number(promoForm.priority) || 0,
        conditions,
        validFrom: promoForm.validFrom || null,
        validTo: promoForm.validTo || null,
        maxUses: promoForm.maxUses.trim() === '' ? null : Number(promoForm.maxUses),
        isActive: promoForm.isActive,
        notes: promoForm.notes.trim() || null,
      };
      if (promoForm.id == null) {
        await createLegalPromoRule(payload);
        onSuccess('Акционное правило создано');
      } else {
        await updateLegalPromoRule(promoForm.id, payload);
        onSuccess('Акционное правило обновлено');
      }
      setPromoForm(null);
      await loadAll();
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось сохранить акционное правило'));
    } finally {
      setBusy(false);
    }
  };

  const handleTogglePromo = async (promo: LegalPromoRule) => {
    try {
      setBusy(true);
      onError(null);
      await updateLegalPromoRule(promo.id, { isActive: !promo.isActive });
      await loadAll();
      onSuccess(promo.isActive ? 'Акция выключена' : 'Акция активирована');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось изменить статус акции'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeletePromo = async (promo: LegalPromoRule) => {
    if (!window.confirm(`Удалить акцию «${promo.name}»?`)) return;
    try {
      setBusy(true);
      onError(null);
      await deleteLegalPromoRule(promo.id);
      await loadAll();
      onSuccess('Акция удалена');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось удалить акцию'));
    } finally {
      setBusy(false);
    }
  };

  const filteredAudit = useMemo(
    () => (auditFilter ? auditEntries.filter((a) => a.entityType === auditFilter) : auditEntries),
    [auditEntries, auditFilter],
  );

  const pendingApprovalsCount = useMemo(
    () => approvals.filter((a) => a.status === 'pending').length,
    [approvals],
  );

  const filteredApprovals = useMemo(
    () => (approvalFilter ? approvals.filter((a) => a.status === approvalFilter) : approvals),
    [approvals, approvalFilter],
  );

  const handleDecideApproval = async (req: DiscountApprovalRequest, decision: 'approved' | 'rejected') => {
    try {
      setBusy(true);
      onError(null);
      await decideDiscountApprovalRequest(req.id, {
        decision,
        comment: approvalComments[req.id]?.trim() || undefined,
      });
      await loadAll();
      onSuccess(
        decision === 'approved'
          ? `Заявка #${req.id} одобрена (${req.requestedDiscountPercent}%)`
          : `Заявка #${req.id} отклонена`,
      );
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось обработать заявку'));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveRoleLimit = async () => {
    if (!limitForm) return;
    try {
      setBusy(true);
      onError(null);
      await upsertDiscountRoleLimit({
        targetType: limitForm.targetType,
        targetKey: limitForm.targetKey.trim(),
        maxManualDiscountPercent: Number(limitForm.maxManualDiscountPercent.replace(',', '.')) || 0,
        maxTotalDiscountPercent: Number(limitForm.maxTotalDiscountPercent.replace(',', '.')) || 25,
        canApprove: limitForm.canApprove,
        canUnlockOrderDiscount: limitForm.canUnlockOrderDiscount,
        notes: limitForm.notes.trim() || null,
      });
      setLimitForm(null);
      await loadAll();
      onSuccess('Лимит скидок сохранён');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось сохранить лимит скидок'));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteRoleLimit = async (lim: DiscountRoleLimit) => {
    if (!window.confirm(`Удалить лимит для ${lim.targetType}:${lim.targetKey}?`)) return;
    try {
      setBusy(true);
      onError(null);
      await deleteDiscountRoleLimit(lim.id);
      await loadAll();
      onSuccess('Лимит удалён');
    } catch (err) {
      onError(await getApiErrorMessage(err, 'Не удалось удалить лимит'));
    } finally {
      setBusy(false);
    }
  };

  if (loading) {
    return <LoadingState message="Загрузка системы скидок юрлиц..." />;
  }

  return (
    <div className="pricing-section legal-discounts-tab">
      <div className="section-header">
        <h3>Скидки для юридических лиц</h3>
        <p>Шкалы оборота и суммы заказа, защита маржи (Margin Guard) и группы компаний (холдинги)</p>
      </div>

      <div className="legal-discounts-tab__subtabs">
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'approvals' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('approvals')}
        >
          Согласования{pendingApprovalsCount > 0 ? ` (${pendingApprovalsCount})` : ''}
        </button>
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'scales' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('scales')}
        >
          Шкалы ({scales.length})
        </button>
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'groups' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('groups')}
        >
          Группы компаний ({groups.length})
        </button>
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'promos' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('promos')}
        >
          Акции ({promos.length})
        </button>
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'limits' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('limits')}
        >
          Лимиты ролей ({roleLimits.length})
        </button>
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'settings' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('settings')}
        >
          Настройки и Margin Guard
        </button>
        <button
          type="button"
          className={`legal-discounts-tab__chip ${subTab === 'audit' ? 'legal-discounts-tab__chip--active' : ''}`}
          onClick={() => setSubTab('audit')}
        >
          Аудит ({auditEntries.length})
        </button>
      </div>

      {subTab === 'approvals' && (
        <div className="legal-discounts-tab__list">
          <div className="legal-discounts-tab__card-header">
            <select
              className="form-control"
              style={{ width: 200 }}
              value={approvalFilter}
              onChange={(e) => setApprovalFilter(e.target.value as '' | DiscountApprovalStatus)}
            >
              <option value="pending">Ожидают решения</option>
              <option value="">Все заявки</option>
              <option value="approved">Одобренные</option>
              <option value="rejected">Отклонённые</option>
              <option value="cancelled">Отозванные</option>
            </select>
            <Button variant="secondary" size="sm" onClick={() => void loadAll()}>
              Обновить
            </Button>
          </div>

          {filteredApprovals.length === 0 ? (
            <EmptyState
              icon=""
              title="Заявок на согласование нет"
              description="Когда менеджер запросит скидку выше своего лимита, заявка появится здесь"
            />
          ) : (
            filteredApprovals.map((req) => (
              <div key={req.id} className="legal-discounts-tab__card">
                <div className="legal-discounts-tab__card-header">
                  <div className="legal-discounts-tab__card-title">
                    <span>
                      Заказ {req.orderNumber || `#${req.orderId}`} — запрос {req.requestedDiscountPercent}%
                    </span>
                    <span
                      className={`legal-discounts-tab__badge ${
                        req.status === 'approved'
                          ? 'legal-discounts-tab__badge--active'
                          : req.status === 'pending'
                            ? 'legal-discounts-tab__badge--default'
                            : 'legal-discounts-tab__badge--inactive'
                      }`}
                    >
                      {APPROVAL_STATUS_LABELS[req.status] ?? req.status}
                    </span>
                  </div>
                  <span className="legal-discounts-tab__hint">
                    ~{req.estimatedDiscountAmount.toFixed(2)} BYN от {req.orderSubtotal.toFixed(2)} BYN
                  </span>
                </div>
                <p className="legal-discounts-tab__hint">
                  Клиент: <strong>{req.customerName || '—'}</strong> · Инициатор:{' '}
                  <strong>{req.requestedByName || `#${req.requestedByUserId}`}</strong> · Причина:{' '}
                  <strong>{req.reason}</strong>
                </p>
                {req.decisionComment && (
                  <p className="legal-discounts-tab__hint">
                    Комментарий ({req.approverName || 'руководитель'}): {req.decisionComment}
                  </p>
                )}
                {req.status === 'pending' && isAdmin && (
                  <div className="legal-discounts-tab__actions">
                    <input
                      className="form-control"
                      style={{ flex: '1 1 220px' }}
                      placeholder="Комментарий к решению (опционально)"
                      value={approvalComments[req.id] ?? ''}
                      onChange={(e) =>
                        setApprovalComments((prev) => ({ ...prev, [req.id]: e.target.value }))
                      }
                    />
                    <Button
                      variant="success"
                      size="sm"
                      loading={busy}
                      onClick={() => handleDecideApproval(req, 'approved')}
                    >
                      Одобрить
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busy}
                      onClick={() => handleDecideApproval(req, 'rejected')}
                    >
                      Отклонить
                    </Button>
                  </div>
                )}
              </div>
            ))
          )}
        </div>
      )}

      {subTab === 'limits' && (
        <div className="legal-discounts-tab__list">
          {isAdmin && !limitForm && (
            <div className="legal-discounts-tab__actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() =>
                  setLimitForm({
                    targetType: 'role',
                    targetKey: 'manager',
                    maxManualDiscountPercent: '10',
                    maxTotalDiscountPercent: '25',
                    canApprove: false,
                    canUnlockOrderDiscount: false,
                    notes: '',
                  })
                }
              >
                + Добавить / изменить лимит
              </Button>
            </div>
          )}

          {limitForm && (
            <div className="legal-discounts-tab__card">
              <div className="legal-discounts-tab__card-header">
                <h4 className="legal-discounts-tab__card-title">Настройка лимита скидок</h4>
                <div className="legal-discounts-tab__actions">
                  <Button variant="success" size="sm" loading={busy} onClick={handleSaveRoleLimit}>
                    Сохранить
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setLimitForm(null)}>
                    Отмена
                  </Button>
                </div>
              </div>
              <div className="legal-discounts-tab__grid">
                <FormField label="Тип цели">
                  <select
                    className="form-control"
                    value={limitForm.targetType}
                    onChange={(e) =>
                      setLimitForm((p) =>
                        p ? { ...p, targetType: e.target.value as DiscountRoleLimitTargetType } : p,
                      )
                    }
                  >
                    <option value="role">Роль</option>
                    <option value="user">ID пользователя</option>
                  </select>
                </FormField>
                <FormField label={limitForm.targetType === 'role' ? 'Роль (admin / manager / user)' : 'ID пользователя'}>
                  <input
                    className="form-control"
                    value={limitForm.targetKey}
                    onChange={(e) => setLimitForm((p) => (p ? { ...p, targetKey: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Макс. ручная скидка, %">
                  <input
                    type="number"
                    className="form-control"
                    min={0}
                    max={100}
                    value={limitForm.maxManualDiscountPercent}
                    onChange={(e) =>
                      setLimitForm((p) => (p ? { ...p, maxManualDiscountPercent: e.target.value } : p))
                    }
                  />
                </FormField>
                <FormField label="Макс. итоговая скидка, %">
                  <input
                    type="number"
                    className="form-control"
                    min={0}
                    max={100}
                    value={limitForm.maxTotalDiscountPercent}
                    onChange={(e) =>
                      setLimitForm((p) => (p ? { ...p, maxTotalDiscountPercent: e.target.value } : p))
                    }
                  />
                </FormField>
              </div>
              <div className="legal-discounts-tab__actions">
                <label className="legal-discounts-tab__checkbox">
                  <input
                    type="checkbox"
                    checked={limitForm.canApprove}
                    onChange={(e) => setLimitForm((p) => (p ? { ...p, canApprove: e.target.checked } : p))}
                  />
                  Может согласовывать заявки
                </label>
                <label className="legal-discounts-tab__checkbox">
                  <input
                    type="checkbox"
                    checked={limitForm.canUnlockOrderDiscount}
                    onChange={(e) =>
                      setLimitForm((p) => (p ? { ...p, canUnlockOrderDiscount: e.target.checked } : p))
                    }
                  />
                  Может снимать замок скидки
                </label>
              </div>
            </div>
          )}

          <div className="legal-discounts-tab__card">
            <table className="legal-discounts-tab__tiers-table">
              <thead>
                <tr>
                  <th>Тип</th>
                  <th>Ключ</th>
                  <th>Ручная скидка до</th>
                  <th>Итого до</th>
                  <th>Согласование</th>
                  <th>Снятие замка</th>
                  <th />
                </tr>
              </thead>
              <tbody>
                {roleLimits.map((lim) => (
                  <tr key={lim.id}>
                    <td>{lim.targetType === 'role' ? 'Роль' : 'Пользователь'}</td>
                    <td>
                      <strong>{lim.targetKey}</strong>
                    </td>
                    <td>{lim.maxManualDiscountPercent}%</td>
                    <td>{lim.maxTotalDiscountPercent}%</td>
                    <td>{lim.canApprove ? 'Да' : 'Нет'}</td>
                    <td>{lim.canUnlockOrderDiscount ? 'Да' : 'Нет'}</td>
                    <td>
                      {isAdmin && (
                        <div className="legal-discounts-tab__actions">
                          <Button
                            variant="primary"
                            size="sm"
                            onClick={() =>
                              setLimitForm({
                                targetType: lim.targetType,
                                targetKey: lim.targetKey,
                                maxManualDiscountPercent: String(lim.maxManualDiscountPercent),
                                maxTotalDiscountPercent: String(lim.maxTotalDiscountPercent),
                                canApprove: lim.canApprove,
                                canUnlockOrderDiscount: lim.canUnlockOrderDiscount,
                                notes: lim.notes ?? '',
                              })
                            }
                          >
                            Изменить
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            loading={busy}
                            onClick={() => handleDeleteRoleLimit(lim)}
                          >
                            Удалить
                          </Button>
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {subTab === 'settings' && (
        <div className="legal-discounts-tab__card">
          <div className="legal-discounts-tab__card-header">
            <h4 className="legal-discounts-tab__card-title">Глобальные правила расчёта</h4>
            <Button
              variant="success"
              size="sm"
              loading={busy}
              disabled={!isAdmin}
              onClick={handleSaveSettings}
            >
              Сохранить настройки
            </Button>
          </div>
          {!isAdmin && (
            <p className="legal-discounts-tab__hint">
              Изменение глобальных правил доступно только администратору.
            </p>
          )}
          <div className="legal-discounts-tab__grid">
            <FormField label="Режим совмещения скидок">
              <select
                className="form-control"
                value={settings.stackingMode}
                disabled={!isAdmin}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, stackingMode: e.target.value as StackingMode }))
                }
              >
                {Object.entries(STACKING_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField label="Максимальный потолок скидки, %">
              <input
                type="number"
                className="form-control"
                min={0}
                max={100}
                step={0.5}
                disabled={!isAdmin}
                value={settings.maxDiscountPercent}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    maxDiscountPercent: Number(e.target.value) || 0,
                  }))
                }
              />
            </FormField>
            <FormField label="Мин. наценка над себестоимостью, %">
              <input
                type="number"
                className="form-control"
                min={0}
                max={500}
                step={1}
                disabled={!isAdmin}
                value={settings.minMarkupPercent}
                onChange={(e) =>
                  setSettings((prev) => ({
                    ...prev,
                    minMarkupPercent: Number(e.target.value) || 0,
                  }))
                }
              />
            </FormField>
            <FormField label="Реакция Margin Guard">
              <select
                className="form-control"
                value={settings.marginMode}
                disabled={!isAdmin}
                onChange={(e) =>
                  setSettings((prev) => ({ ...prev, marginMode: e.target.value as MarginGuardMode }))
                }
              >
                {Object.entries(MARGIN_MODE_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
            </FormField>
          </div>
          <p className="legal-discounts-tab__hint">
            Защита маржи считается по прямой себестоимости из материалов, печати и макета:
            минимальная цена = себестоимость × (1 + {settings.minMarkupPercent}%). Исходная цена никогда не повышается.
          </p>
        </div>
      )}

      {subTab === 'scales' && (
        <div className="legal-discounts-tab__list">
          {isAdmin && !scaleForm && (
            <div className="legal-discounts-tab__actions">
              <Button variant="primary" size="sm" onClick={() => setScaleForm(emptyScaleForm('order_amount'))}>
                + Шкала суммы заказа
              </Button>
              <Button
                variant="primary"
                size="sm"
                onClick={() => setScaleForm(emptyScaleForm('cumulative_turnover'))}
              >
                + Накопительная шкала
              </Button>
            </div>
          )}

          {scaleForm && (
            <div className="legal-discounts-tab__card">
              <div className="legal-discounts-tab__card-header">
                <h4 className="legal-discounts-tab__card-title">
                  {scaleForm.id == null ? 'Новая шкала скидок' : 'Редактирование шкалы'}
                </h4>
                <div className="legal-discounts-tab__actions">
                  <Button variant="success" size="sm" loading={busy} onClick={handleSaveScale}>
                    Сохранить
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setScaleForm(null)}>
                    Отмена
                  </Button>
                </div>
              </div>
              <div className="legal-discounts-tab__grid">
                <FormField label="Название">
                  <input
                    className="form-control"
                    value={scaleForm.name}
                    onChange={(e) => setScaleForm((p) => (p ? { ...p, name: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Тип шкалы">
                  <select
                    className="form-control"
                    value={scaleForm.scaleType}
                    onChange={(e) =>
                      setScaleForm((p) => (p ? { ...p, scaleType: e.target.value as ScaleType } : p))
                    }
                  >
                    <option value="order_amount">От суммы заказа</option>
                    <option value="cumulative_turnover">Накопительный оборот</option>
                  </select>
                </FormField>
                {scaleForm.scaleType === 'cumulative_turnover' && (
                  <>
                    <FormField label="Период расчёта">
                      <select
                        className="form-control"
                        value={scaleForm.periodKind}
                        onChange={(e) =>
                          setScaleForm((p) =>
                            p ? { ...p, periodKind: e.target.value as TurnoverPeriodKind } : p,
                          )
                        }
                      >
                        {Object.entries(PERIOD_LABELS).map(([k, label]) => (
                          <option key={k} value={k}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </FormField>
                    <FormField label="База оборота">
                      <select
                        className="form-control"
                        value={scaleForm.turnoverBasis}
                        onChange={(e) =>
                          setScaleForm((p) =>
                            p ? { ...p, turnoverBasis: e.target.value as TurnoverBasis } : p,
                          )
                        }
                      >
                        {Object.entries(BASIS_LABELS).map(([k, label]) => (
                          <option key={k} value={k}>
                            {label}
                          </option>
                        ))}
                      </select>
                    </FormField>
                  </>
                )}
                <FormField label="Действует с">
                  <input
                    type="date"
                    className="form-control"
                    value={scaleForm.validFrom}
                    onChange={(e) => setScaleForm((p) => (p ? { ...p, validFrom: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Действует по">
                  <input
                    type="date"
                    className="form-control"
                    value={scaleForm.validTo}
                    onChange={(e) => setScaleForm((p) => (p ? { ...p, validTo: e.target.value } : p))}
                  />
                </FormField>
              </div>
              <div className="legal-discounts-tab__actions">
                <label className="legal-discounts-tab__checkbox">
                  <input
                    type="checkbox"
                    checked={scaleForm.isActive}
                    onChange={(e) => setScaleForm((p) => (p ? { ...p, isActive: e.target.checked } : p))}
                  />
                  Активна
                </label>
                <label className="legal-discounts-tab__checkbox">
                  <input
                    type="checkbox"
                    checked={scaleForm.isDefault}
                    onChange={(e) => setScaleForm((p) => (p ? { ...p, isDefault: e.target.checked } : p))}
                  />
                  По умолчанию для всех юрлиц без спец. шкалы
                </label>
                {scaleForm.scaleType === 'cumulative_turnover' && (
                  <label className="legal-discounts-tab__checkbox">
                    <input
                      type="checkbox"
                      checked={scaleForm.holdPreviousPeriod}
                      onChange={(e) =>
                        setScaleForm((p) => (p ? { ...p, holdPreviousPeriod: e.target.checked } : p))
                      }
                    />
                    Удерживать уровень прошлого периода
                  </label>
                )}
              </div>
              <FormField label="Примечание">
                <input
                  className="form-control"
                  value={scaleForm.notes}
                  onChange={(e) => setScaleForm((p) => (p ? { ...p, notes: e.target.value } : p))}
                />
              </FormField>

              <div>
                <div className="legal-discounts-tab__card-header" style={{ marginBottom: 8 }}>
                  <strong>Ступени скидки</strong>
                  <Button
                    variant="secondary"
                    size="sm"
                    onClick={() =>
                      setScaleForm((p) =>
                        p
                          ? {
                              ...p,
                              tiers: [
                                ...p.tiers,
                                { minThreshold: '', maxThreshold: '', discountPercent: '', label: '' },
                              ],
                            }
                          : p,
                      )
                    }
                  >
                    + Ступень
                  </Button>
                </div>
                <table className="legal-discounts-tab__tiers-table">
                  <thead>
                    <tr>
                      <th>От (BYN)</th>
                      <th>До (BYN)</th>
                      <th>Скидка (%)</th>
                      <th>Подпись</th>
                      <th />
                    </tr>
                  </thead>
                  <tbody>
                    {scaleForm.tiers.map((tier, idx) => (
                      <tr key={idx}>
                        <td>
                          <input
                            type="number"
                            className="form-control"
                            min={0}
                            step="any"
                            value={tier.minThreshold}
                            onChange={(e) =>
                              setScaleForm((p) =>
                                p
                                  ? {
                                      ...p,
                                      tiers: p.tiers.map((item, i) =>
                                        i === idx ? { ...item, minThreshold: e.target.value } : item,
                                      ),
                                    }
                                  : p,
                              )
                            }
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            className="form-control"
                            min={0}
                            step="any"
                            placeholder="∞"
                            value={tier.maxThreshold}
                            onChange={(e) =>
                              setScaleForm((p) =>
                                p
                                  ? {
                                      ...p,
                                      tiers: p.tiers.map((item, i) =>
                                        i === idx ? { ...item, maxThreshold: e.target.value } : item,
                                      ),
                                    }
                                  : p,
                              )
                            }
                          />
                        </td>
                        <td>
                          <input
                            type="number"
                            className="form-control"
                            min={0}
                            max={100}
                            step={0.5}
                            value={tier.discountPercent}
                            onChange={(e) =>
                              setScaleForm((p) =>
                                p
                                  ? {
                                      ...p,
                                      tiers: p.tiers.map((item, i) =>
                                        i === idx ? { ...item, discountPercent: e.target.value } : item,
                                      ),
                                    }
                                  : p,
                              )
                            }
                          />
                        </td>
                        <td>
                          <input
                            className="form-control"
                            placeholder="Напр. Базовый"
                            value={tier.label}
                            onChange={(e) =>
                              setScaleForm((p) =>
                                p
                                  ? {
                                      ...p,
                                      tiers: p.tiers.map((item, i) =>
                                        i === idx ? { ...item, label: e.target.value } : item,
                                      ),
                                    }
                                  : p,
                              )
                            }
                          />
                        </td>
                        <td>
                          {scaleForm.tiers.length > 1 && (
                            <Button
                              variant="secondary"
                              size="sm"
                              onClick={() =>
                                setScaleForm((p) =>
                                  p ? { ...p, tiers: p.tiers.filter((_, i) => i !== idx) } : p,
                                )
                              }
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
            </div>
          )}

          {filteredScales.length === 0 ? (
            <EmptyState
              icon=""
              title="Шкалы не найдены"
              description="Создайте шкалу скидок или измените фильтр поиска"
            />
          ) : (
            filteredScales.map((scale) => (
              <div key={scale.id} className="legal-discounts-tab__card">
                <div className="legal-discounts-tab__card-header">
                  <div className="legal-discounts-tab__card-title">
                    <span>{scale.name}</span>
                    <span
                      className={`legal-discounts-tab__badge ${
                        scale.isActive
                          ? 'legal-discounts-tab__badge--active'
                          : 'legal-discounts-tab__badge--inactive'
                      }`}
                    >
                      {scale.isActive ? 'Активна' : 'Неактивна'}
                    </span>
                    {scale.isDefault && (
                      <span className="legal-discounts-tab__badge legal-discounts-tab__badge--default">
                        По умолчанию
                      </span>
                    )}
                  </div>
                  {isAdmin && (
                    <div className="legal-discounts-tab__actions">
                      <Button
                        variant={scale.isActive ? 'secondary' : 'success'}
                        size="sm"
                        loading={busy}
                        onClick={() => handleToggleScaleActive(scale)}
                      >
                        {scale.isActive ? 'Выключить' : 'Активировать'}
                      </Button>
                      {!scale.isDefault && (
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={busy}
                          onClick={() => handleSetDefaultScale(scale)}
                        >
                          По умолчанию
                        </Button>
                      )}
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => setScaleForm(scaleToForm(scale))}
                      >
                        Изменить
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={busy}
                        onClick={() => handleDeleteScale(scale)}
                      >
                        Удалить
                      </Button>
                    </div>
                  )}
                </div>

                <p className="legal-discounts-tab__hint">
                  Тип: <strong>{scale.scaleType === 'order_amount' ? 'От суммы заказа' : 'Накопительный оборот'}</strong>
                  {scale.scaleType === 'cumulative_turnover' && (
                    <>
                      {' · '}Период: <strong>{PERIOD_LABELS[scale.periodKind]}</strong>
                      {' · '}База: <strong>{BASIS_LABELS[scale.turnoverBasis]}</strong>
                      {' · '}Удержание прошлого периода:{' '}
                      <strong>{scale.holdPreviousPeriod ? 'Да' : 'Нет'}</strong>
                    </>
                  )}
                </p>
                {scale.notes && <p className="legal-discounts-tab__hint">{scale.notes}</p>}

                <table className="legal-discounts-tab__tiers-table">
                  <thead>
                    <tr>
                      <th>Диапазон (BYN)</th>
                      <th>Скидка</th>
                      <th>Подпись</th>
                    </tr>
                  </thead>
                  <tbody>
                    {scale.tiers.map((tier, idx) => (
                      <tr key={tier.id ?? idx}>
                        <td>
                          {tier.minThreshold} – {tier.maxThreshold == null ? '∞' : tier.maxThreshold} BYN
                        </td>
                        <td>
                          <strong>{tier.discountPercent}%</strong>
                        </td>
                        <td>{tier.label || '—'}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ))
          )}
        </div>
      )}

      {subTab === 'groups' && (
        <div className="legal-discounts-tab__list">
          {canManageGroups && !groupForm && (
            <div className="legal-discounts-tab__actions">
              <Button
                variant="primary"
                size="sm"
                onClick={() => setGroupForm({ id: null, name: '', notes: '', aggregateTurnover: true })}
              >
                + Новая группа компаний
              </Button>
            </div>
          )}

          {groupForm && (
            <div className="legal-discounts-tab__card">
              <div className="legal-discounts-tab__card-header">
                <h4 className="legal-discounts-tab__card-title">
                  {groupForm.id == null ? 'Новая группа компаний' : 'Редактирование группы'}
                </h4>
                <div className="legal-discounts-tab__actions">
                  <Button variant="success" size="sm" loading={busy} onClick={handleSaveGroup}>
                    Сохранить
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setGroupForm(null)}>
                    Отмена
                  </Button>
                </div>
              </div>
              <div className="legal-discounts-tab__grid">
                <FormField label="Название холдинга / группы">
                  <input
                    className="form-control"
                    value={groupForm.name}
                    onChange={(e) => setGroupForm((p) => (p ? { ...p, name: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Примечание">
                  <input
                    className="form-control"
                    value={groupForm.notes}
                    onChange={(e) => setGroupForm((p) => (p ? { ...p, notes: e.target.value } : p))}
                  />
                </FormField>
              </div>
              <label className="legal-discounts-tab__checkbox">
                <input
                  type="checkbox"
                  checked={groupForm.aggregateTurnover}
                  onChange={(e) =>
                    setGroupForm((p) => (p ? { ...p, aggregateTurnover: e.target.checked } : p))
                  }
                />
                Суммировать оборот всех юрлиц внутри группы
              </label>
            </div>
          )}

          {groupProfileDraft && (
            <div className="legal-discounts-tab__card">
              <div className="legal-discounts-tab__card-header">
                <h4 className="legal-discounts-tab__card-title">
                  Договор группы #{groupProfileDraft.groupId}
                </h4>
                <div className="legal-discounts-tab__actions">
                  <Button variant="success" size="sm" loading={busy} onClick={handleSaveGroupProfile}>
                    Сохранить
                  </Button>
                  {groupProfileDraft.profileId != null && (
                    <Button
                      variant="secondary"
                      size="sm"
                      loading={busy}
                      onClick={() => handleDeleteGroupProfile(groupProfileDraft.profileId!)}
                    >
                      Удалить договор
                    </Button>
                  )}
                  <Button variant="secondary" size="sm" onClick={() => setGroupProfileDraft(null)}>
                    Отмена
                  </Button>
                </div>
              </div>
              <div className="legal-discounts-tab__grid">
                <FormField label="Номер договора">
                  <input
                    className="form-control"
                    value={groupProfileDraft.contractNumber}
                    onChange={(e) =>
                      setGroupProfileDraft((p) => (p ? { ...p, contractNumber: e.target.value } : p))
                    }
                  />
                </FormField>
                <FormField label="Базовая скидка (%)">
                  <input
                    type="number"
                    className="form-control"
                    min={0}
                    max={100}
                    step={0.5}
                    value={groupProfileDraft.baseDiscountPercent}
                    onChange={(e) =>
                      setGroupProfileDraft((p) =>
                        p ? { ...p, baseDiscountPercent: e.target.value } : p,
                      )
                    }
                  />
                </FormField>
                <FormField label="Режим совмещения">
                  <select
                    className="form-control"
                    value={groupProfileDraft.stackingMode}
                    onChange={(e) =>
                      setGroupProfileDraft((p) =>
                        p ? { ...p, stackingMode: e.target.value as StackingMode } : p,
                      )
                    }
                  >
                    {Object.entries(STACKING_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </FormField>
                <FormField label="Статус">
                  <select
                    className="form-control"
                    value={groupProfileDraft.status}
                    onChange={(e) =>
                      setGroupProfileDraft((p) =>
                        p
                          ? {
                              ...p,
                              status: e.target.value as 'active' | 'draft' | 'suspended' | 'expired',
                            }
                          : p,
                      )
                    }
                  >
                    <option value="active">Активен</option>
                    <option value="draft">Черновик</option>
                    <option value="suspended">Приостановлен</option>
                    <option value="expired">Истёк</option>
                  </select>
                </FormField>
              </div>
            </div>
          )}

          {filteredGroups.length === 0 ? (
            <EmptyState
              icon=""
              title="Групп компаний пока нет"
              description="Объедините несколько юрлиц в холдинг для суммирования оборота и общих договорных условий"
            />
          ) : (
            filteredGroups.map((group) => {
              const profile = groupProfiles.find((p) => p.legalGroupId === group.id) ?? null;
              return (
                <div key={group.id} className="legal-discounts-tab__card">
                  <div className="legal-discounts-tab__card-header">
                    <div className="legal-discounts-tab__card-title">
                      <span>{group.name}</span>
                      <span className="legal-discounts-tab__badge legal-discounts-tab__badge--default">
                        Компаний: {group.memberCount ?? 0}
                      </span>
                      <span
                        className={`legal-discounts-tab__badge ${
                          group.aggregateTurnover
                            ? 'legal-discounts-tab__badge--active'
                            : 'legal-discounts-tab__badge--inactive'
                        }`}
                      >
                        {group.aggregateTurnover ? 'Суммирует оборот' : 'Без суммирования оборота'}
                      </span>
                    </div>
                    {canManageGroups && (
                      <div className="legal-discounts-tab__actions">
                        <Button
                          variant="secondary"
                          size="sm"
                          onClick={() =>
                            setGroupProfileDraft({
                              groupId: group.id,
                              profileId: profile?.id ?? null,
                              contractNumber: profile?.contractNumber ?? '',
                              baseDiscountPercent: String(profile?.baseDiscountPercent ?? 0),
                              stackingMode: profile?.stackingMode ?? 'max',
                              status: profile?.status ?? 'active',
                            })
                          }
                        >
                          {profile ? `Договор (${profile.baseDiscountPercent}%)` : '+ Договор группы'}
                        </Button>
                        <Button
                          variant="primary"
                          size="sm"
                          onClick={() =>
                            setGroupForm({
                              id: group.id,
                              name: group.name,
                              notes: group.notes ?? '',
                              aggregateTurnover: group.aggregateTurnover,
                            })
                          }
                        >
                          Изменить
                        </Button>
                        <Button
                          variant="secondary"
                          size="sm"
                          loading={busy}
                          onClick={() => handleDeleteGroup(group)}
                        >
                          Удалить
                        </Button>
                      </div>
                    )}
                  </div>
                  {group.notes && <p className="legal-discounts-tab__hint">{group.notes}</p>}
                  {profile && (
                    <p className="legal-discounts-tab__hint">
                      Групповой договор {profile.contractNumber ? `№${profile.contractNumber}` : ''}:{' '}
                      <strong>{profile.baseDiscountPercent}%</strong> · {STACKING_LABELS[profile.stackingMode]}
                    </p>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}

      {subTab === 'promos' && (
        <div className="legal-discounts-tab__list">
          {isAdmin && !promoForm && (
            <div className="legal-discounts-tab__actions">
              <Button variant="primary" size="sm" onClick={() => setPromoForm(emptyPromoForm())}>
                + Новое акционное правило
              </Button>
            </div>
          )}

          {promoForm && (
            <div className="legal-discounts-tab__card">
              <div className="legal-discounts-tab__card-header">
                <h4 className="legal-discounts-tab__card-title">
                  {promoForm.id == null ? 'Новая акция' : 'Редактирование акции'}
                </h4>
                <div className="legal-discounts-tab__actions">
                  <Button variant="success" size="sm" loading={busy} onClick={handleSavePromo}>
                    Сохранить
                  </Button>
                  <Button variant="secondary" size="sm" onClick={() => setPromoForm(null)}>
                    Отмена
                  </Button>
                </div>
              </div>
              <div className="legal-discounts-tab__grid">
                <FormField label="Название">
                  <input
                    className="form-control"
                    value={promoForm.name}
                    onChange={(e) => setPromoForm((p) => (p ? { ...p, name: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Код (опционально)">
                  <input
                    className="form-control"
                    value={promoForm.code}
                    onChange={(e) => setPromoForm((p) => (p ? { ...p, code: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Тип правила">
                  <select
                    className="form-control"
                    value={promoForm.ruleType}
                    onChange={(e) =>
                      setPromoForm((p) => (p ? { ...p, ruleType: e.target.value as PromoRuleType } : p))
                    }
                  >
                    {Object.entries(PROMO_TYPE_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </FormField>
                <FormField label="Скидка, %">
                  <input
                    type="number"
                    className="form-control"
                    min={0}
                    max={100}
                    step={0.5}
                    value={promoForm.discountPercent}
                    onChange={(e) =>
                      setPromoForm((p) => (p ? { ...p, discountPercent: e.target.value } : p))
                    }
                  />
                </FormField>
                <FormField label="Совмещение">
                  <select
                    className="form-control"
                    value={promoForm.stackingMode}
                    onChange={(e) =>
                      setPromoForm((p) =>
                        p ? { ...p, stackingMode: e.target.value as PromoStackingMode } : p,
                      )
                    }
                  >
                    {Object.entries(PROMO_STACK_LABELS).map(([k, label]) => (
                      <option key={k} value={k}>
                        {label}
                      </option>
                    ))}
                  </select>
                </FormField>
                {promoForm.ruleType === 'prepayment' && (
                  <FormField label="Мин. предоплата, %">
                    <input
                      type="number"
                      className="form-control"
                      min={0}
                      max={100}
                      value={promoForm.minPrepaymentPercent}
                      onChange={(e) =>
                        setPromoForm((p) =>
                          p ? { ...p, minPrepaymentPercent: e.target.value } : p,
                        )
                      }
                    />
                  </FormField>
                )}
                {(promoForm.ruleType === 'promo_period' || promoForm.ruleType === 'first_legal_order') && (
                  <FormField label="Мин. сумма заказа, BYN">
                    <input
                      type="number"
                      className="form-control"
                      min={0}
                      value={promoForm.minOrderSubtotal}
                      onChange={(e) =>
                        setPromoForm((p) => (p ? { ...p, minOrderSubtotal: e.target.value } : p))
                      }
                    />
                  </FormField>
                )}
                {promoForm.ruleType === 'item_volume' && (
                  <>
                    <FormField label="Мин. тираж позиции, шт.">
                      <input
                        type="number"
                        className="form-control"
                        min={1}
                        value={promoForm.minQuantity}
                        onChange={(e) =>
                          setPromoForm((p) => (p ? { ...p, minQuantity: e.target.value } : p))
                        }
                      />
                    </FormField>
                    <FormField label="Мин. сумма позиции, BYN">
                      <input
                        type="number"
                        className="form-control"
                        min={0}
                        value={promoForm.minItemSubtotal}
                        onChange={(e) =>
                          setPromoForm((p) => (p ? { ...p, minItemSubtotal: e.target.value } : p))
                        }
                      />
                    </FormField>
                  </>
                )}
                <FormField label="Действует с">
                  <input
                    type="date"
                    className="form-control"
                    value={promoForm.validFrom}
                    onChange={(e) => setPromoForm((p) => (p ? { ...p, validFrom: e.target.value } : p))}
                  />
                </FormField>
                <FormField label="Действует по">
                  <input
                    type="date"
                    className="form-control"
                    value={promoForm.validTo}
                    onChange={(e) => setPromoForm((p) => (p ? { ...p, validTo: e.target.value } : p))}
                  />
                </FormField>
              </div>
              <label className="legal-discounts-tab__checkbox">
                <input
                  type="checkbox"
                  checked={promoForm.isActive}
                  onChange={(e) => setPromoForm((p) => (p ? { ...p, isActive: e.target.checked } : p))}
                />
                Активна
              </label>
            </div>
          )}

          {promos.length === 0 ? (
            <EmptyState
              icon=""
              title="Акционных правил нет"
              description="Добавьте скидки за предоплату, первый заказ, объём позиции или акционный период"
            />
          ) : (
            promos.map((promo) => (
              <div key={promo.id} className="legal-discounts-tab__card">
                <div className="legal-discounts-tab__card-header">
                  <div className="legal-discounts-tab__card-title">
                    <span>{promo.name}</span>
                    <span className="legal-discounts-tab__badge legal-discounts-tab__badge--default">
                      {PROMO_TYPE_LABELS[promo.ruleType]} · {promo.discountPercent}%
                    </span>
                    <span
                      className={`legal-discounts-tab__badge ${
                        promo.isActive
                          ? 'legal-discounts-tab__badge--active'
                          : 'legal-discounts-tab__badge--inactive'
                      }`}
                    >
                      {promo.isActive ? 'Активна' : 'Выключена'}
                    </span>
                  </div>
                  {isAdmin && (
                    <div className="legal-discounts-tab__actions">
                      <Button
                        variant={promo.isActive ? 'secondary' : 'success'}
                        size="sm"
                        loading={busy}
                        onClick={() => handleTogglePromo(promo)}
                      >
                        {promo.isActive ? 'Выключить' : 'Активировать'}
                      </Button>
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => setPromoForm(promoToForm(promo))}
                      >
                        Изменить
                      </Button>
                      <Button
                        variant="secondary"
                        size="sm"
                        loading={busy}
                        onClick={() => handleDeletePromo(promo)}
                      >
                        Удалить
                      </Button>
                    </div>
                  )}
                </div>
                <p className="legal-discounts-tab__hint">
                  Совмещение: <strong>{PROMO_STACK_LABELS[promo.stackingMode]}</strong>
                  {promo.code ? ` · Код: ${promo.code}` : ''}
                  {promo.validFrom || promo.validTo
                    ? ` · Период: ${promo.validFrom?.slice(0, 10) || '∞'} — ${promo.validTo?.slice(0, 10) || '∞'}`
                    : ''}
                </p>
              </div>
            ))
          )}
        </div>
      )}

      {subTab === 'audit' && (
        <div className="legal-discounts-tab__card">
          <div className="legal-discounts-tab__card-header">
            <h4 className="legal-discounts-tab__card-title">Журнал изменений</h4>
            <div className="legal-discounts-tab__actions">
              <select
                className="form-control"
                style={{ width: 200 }}
                value={auditFilter}
                onChange={(e) => setAuditFilter(e.target.value)}
              >
                <option value="">Все сущности</option>
                {Object.entries(AUDIT_ENTITY_LABELS).map(([k, label]) => (
                  <option key={k} value={k}>
                    {label}
                  </option>
                ))}
              </select>
              <Button variant="secondary" size="sm" onClick={() => void loadAll()}>
                Обновить
              </Button>
            </div>
          </div>
          {filteredAudit.length === 0 ? (
            <p className="legal-discounts-tab__hint">Записей аудита пока нет.</p>
          ) : (
            <table className="legal-discounts-tab__tiers-table">
              <thead>
                <tr>
                  <th>Дата</th>
                  <th>Пользователь</th>
                  <th>Сущность</th>
                  <th>Действие</th>
                  <th>Причина</th>
                </tr>
              </thead>
              <tbody>
                {filteredAudit.map((entry) => (
                  <tr key={entry.id}>
                    <td>{entry.createdAt}</td>
                    <td>{entry.userName || (entry.userId ? `#${entry.userId}` : '—')}</td>
                    <td>
                      {AUDIT_ENTITY_LABELS[entry.entityType] ?? entry.entityType}
                      {entry.entityId != null ? ` #${entry.entityId}` : ''}
                    </td>
                    <td>{entry.action}</td>
                    <td>{entry.reason || '—'}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </div>
  );
};
