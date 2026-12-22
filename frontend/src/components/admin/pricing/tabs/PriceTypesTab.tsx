import React, { useState, useEffect, useCallback } from 'react';
import { Button, FormField, StatusBadge, EmptyState } from '../../../common';
import { getPriceTypes, updatePriceType, createPriceType, deletePriceType } from '../../../../services/pricing';
import type {
  PriceType,
  PriceTypeApplyTarget,
  PriceTypeLegalDiscountPolicy,
} from '../../../../types/pricing';

const formatMultiplier = (m: number) => {
  if (m >= 1) return `×${m} (+${((m - 1) * 100).toFixed(0)}%)`;
  return `×${m} (−${((1 - m) * 100).toFixed(1)}%)`;
};

const POLICY_LABELS: Record<PriceTypeLegalDiscountPolicy, string> = {
  allowed: 'Скидки юрлиц разрешены',
  forbidden: 'Скидки юрлиц запрещены',
  best_of: 'Лучшее из двух',
};

const APPLY_TARGET_LABELS: Record<PriceTypeApplyTarget, string> = {
  print_only: 'Только печать',
  full_item: 'Вся позиция',
};

function createEmptyForm(): Partial<PriceType> {
  return {
    key: '',
    name: '',
    multiplier: 1,
    productionDays: 3,
    description: '',
    showInCrm: true,
    showOnWebsite: true,
    showInMiniapp: true,
    legalOnly: false,
    applyTarget: 'print_only',
    legalDiscountPolicy: 'allowed',
    isUrgent: false,
    slaCrmHours: null,
    slaWebsiteHours: null,
    slaLabelCrm: '',
    slaLabelWebsite: '',
    color: '#1976d2',
  };
}

function formFromItem(item: PriceType): Partial<PriceType> {
  return {
    name: item.name,
    multiplier: item.multiplier,
    productionDays: item.productionDays,
    description: item.description ?? '',
    showInCrm: item.showInCrm !== false,
    showOnWebsite: item.showOnWebsite !== false,
    showInMiniapp: item.showInMiniapp !== false,
    legalOnly: Boolean(item.legalOnly),
    applyTarget: item.applyTarget ?? 'print_only',
    legalDiscountPolicy: item.legalDiscountPolicy ?? 'allowed',
    isUrgent: Boolean(item.isUrgent),
    slaCrmHours: item.slaCrmHours ?? null,
    slaWebsiteHours: item.slaWebsiteHours ?? null,
    slaLabelCrm: item.slaLabelCrm ?? '',
    slaLabelWebsite: item.slaLabelWebsite ?? '',
    color: item.color ?? '',
  };
}

interface PriceTypeFieldsProps {
  form: Partial<PriceType>;
  setForm: React.Dispatch<React.SetStateAction<Partial<PriceType>>>;
  isCreate?: boolean;
}

const PriceTypeFields: React.FC<PriceTypeFieldsProps> = ({ form, setForm, isCreate = false }) => {
  const handleLegalOnlyChange = (checked: boolean) => {
    setForm((prev) => ({
      ...prev,
      legalOnly: checked,
      ...(checked ? { showOnWebsite: false, showInMiniapp: false } : {}),
    }));
  };

  return (
    <div className="field-group">
      {isCreate && (
        <FormField label="Ключ (латиница)">
          <input
            type="text"
            value={form.key ?? ''}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                key: e.target.value.toLowerCase().replace(/[^a-z0-9_-]+/g, '_'),
              }))
            }
            className="form-control"
            placeholder="b2b_opt"
          />
        </FormField>
      )}
      <FormField label="Название">
        <input
          type="text"
          value={form.name ?? ''}
          onChange={(e) => setForm((prev) => ({ ...prev, name: e.target.value }))}
          className="form-control"
          placeholder="Название типа цены"
        />
      </FormField>
      <FormField label="Множитель">
        <input
          type="number"
          step="0.01"
          min="0.01"
          max="10"
          value={form.multiplier ?? 1}
          onChange={(e) =>
            setForm((prev) => ({ ...prev, multiplier: parseFloat(e.target.value) || 1 }))
          }
          className="form-control"
        />
      </FormField>
      <FormField label="Область множителя">
        <select
          className="form-control"
          value={form.applyTarget ?? 'print_only'}
          onChange={(e) =>
            setForm((prev) => ({
              ...prev,
              applyTarget: e.target.value as PriceTypeApplyTarget,
            }))
          }
        >
          <option value="print_only">{APPLY_TARGET_LABELS.print_only}</option>
          <option value="full_item">{APPLY_TARGET_LABELS.full_item}</option>
        </select>
      </FormField>
      <FormField label="Политика скидок юрлиц">
        <select
          className="form-control"
          value={form.legalDiscountPolicy ?? 'allowed'}
          onChange={(e) =>
            setForm((prev) => ({
              ...prev,
              legalDiscountPolicy: e.target.value as PriceTypeLegalDiscountPolicy,
            }))
          }
        >
          <option value="allowed">{POLICY_LABELS.allowed}</option>
          <option value="best_of">{POLICY_LABELS.best_of}</option>
          <option value="forbidden">{POLICY_LABELS.forbidden}</option>
        </select>
      </FormField>
      <FormField label="Каналы видимости">
        <div className="flex gap-3" style={{ flexWrap: 'wrap', paddingTop: 4 }}>
          <label>
            <input
              type="checkbox"
              checked={form.showInCrm !== false}
              onChange={(e) => setForm((prev) => ({ ...prev, showInCrm: e.target.checked }))}
            />{' '}
            CRM
          </label>
          <label>
            <input
              type="checkbox"
              checked={form.showOnWebsite !== false}
              onChange={(e) => setForm((prev) => ({ ...prev, showOnWebsite: e.target.checked }))}
            />{' '}
            Сайт
          </label>
          <label>
            <input
              type="checkbox"
              checked={form.showInMiniapp !== false}
              onChange={(e) => setForm((prev) => ({ ...prev, showInMiniapp: e.target.checked }))}
            />{' '}
            Mini App
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(form.legalOnly)}
              onChange={(e) => handleLegalOnlyChange(e.target.checked)}
            />{' '}
            Только для юрлиц (B2B)
          </label>
          <label>
            <input
              type="checkbox"
              checked={Boolean(form.isUrgent)}
              onChange={(e) => setForm((prev) => ({ ...prev, isUrgent: e.target.checked }))}
            />{' '}
            Срочный тариф
          </label>
        </div>
      </FormField>
      <FormField label="Срок (дней)">
        <input
          type="number"
          min="1"
          max="30"
          value={form.productionDays ?? 3}
          onChange={(e) =>
            setForm((prev) => ({ ...prev, productionDays: parseInt(e.target.value, 10) || 3 }))
          }
          className="form-control"
        />
      </FormField>
      <FormField label="SLA CRM (часы / подпись)">
        <div className="flex gap-2">
          <input
            type="number"
            min="0"
            step="0.5"
            placeholder="Часы"
            value={form.slaCrmHours ?? ''}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                slaCrmHours: e.target.value === '' ? null : Number(e.target.value),
              }))
            }
            className="form-control"
          />
          <input
            type="text"
            placeholder="Напр. 24 часа"
            value={form.slaLabelCrm ?? ''}
            onChange={(e) => setForm((prev) => ({ ...prev, slaLabelCrm: e.target.value }))}
            className="form-control"
          />
        </div>
      </FormField>
      <FormField label="SLA Сайт (часы / подпись)">
        <div className="flex gap-2">
          <input
            type="number"
            min="0"
            step="0.5"
            placeholder="Часы"
            value={form.slaWebsiteHours ?? ''}
            onChange={(e) =>
              setForm((prev) => ({
                ...prev,
                slaWebsiteHours: e.target.value === '' ? null : Number(e.target.value),
              }))
            }
            className="form-control"
          />
          <input
            type="text"
            placeholder="Напр. 48 часов"
            value={form.slaLabelWebsite ?? ''}
            onChange={(e) => setForm((prev) => ({ ...prev, slaLabelWebsite: e.target.value }))}
            className="form-control"
          />
        </div>
      </FormField>
      <FormField label="Цвет">
        <input
          type="text"
          value={form.color ?? ''}
          onChange={(e) => setForm((prev) => ({ ...prev, color: e.target.value }))}
          className="form-control"
          placeholder="#1976d2"
        />
      </FormField>
      <FormField label="Описание">
        <input
          type="text"
          value={form.description ?? ''}
          onChange={(e) => setForm((prev) => ({ ...prev, description: e.target.value }))}
          className="form-control"
          placeholder="Описание"
        />
      </FormField>
    </div>
  );
};

interface PriceTypesTabProps {
  searchTerm: string;
  onError?: (msg: string) => void;
  onSuccess?: (msg: string) => void;
}

export const PriceTypesTab: React.FC<PriceTypesTabProps> = ({
  searchTerm,
  onError,
  onSuccess,
}) => {
  const [items, setItems] = useState<PriceType[]>([]);
  const [loading, setLoading] = useState(true);
  const [editingId, setEditingId] = useState<number | null>(null);
  const [editForm, setEditForm] = useState<Partial<PriceType>>({});
  const [saving, setSaving] = useState(false);

  const load = useCallback(async () => {
    try {
      setLoading(true);
      const list = await getPriceTypes(false);
      setItems(list);
    } catch (e: any) {
      onError?.(e?.message || 'Не удалось загрузить типы цен');
    } finally {
      setLoading(false);
    }
  }, [onError]);

  useEffect(() => {
    load();
  }, [load]);

  const filteredItems = items.filter(
    (item) =>
      !searchTerm ||
      item.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
      item.key.toLowerCase().includes(searchTerm.toLowerCase())
  );

  const handleEdit = useCallback((item: PriceType) => {
    setEditingId(item.id);
    setEditForm(formFromItem(item));
  }, []);

  const handleCancel = useCallback(() => {
    setEditingId(null);
    setEditForm({});
  }, []);

  const handleSave = useCallback(async () => {
    if (editingId == null) return;
    try {
      setSaving(true);
      const common = {
        name: (editForm.name ?? '').trim(),
        multiplier: Number(editForm.multiplier ?? 1),
        productionDays: Number(editForm.productionDays ?? 3),
        description: editForm.description ? editForm.description.trim() : null,
        showInCrm: editForm.showInCrm !== false,
        showOnWebsite: editForm.showOnWebsite !== false,
        showInMiniapp: editForm.showInMiniapp !== false,
        legalOnly: Boolean(editForm.legalOnly),
        applyTarget: editForm.applyTarget ?? 'print_only',
        legalDiscountPolicy: editForm.legalDiscountPolicy ?? 'allowed',
        isUrgent: Boolean(editForm.isUrgent),
        slaCrmHours: editForm.slaCrmHours ?? null,
        slaWebsiteHours: editForm.slaWebsiteHours ?? null,
        slaLabelCrm: editForm.slaLabelCrm ? editForm.slaLabelCrm.trim() : null,
        slaLabelWebsite: editForm.slaLabelWebsite ? editForm.slaLabelWebsite.trim() : null,
        color: editForm.color ? editForm.color.trim() : null,
      };
      if (editingId === -1) {
        await createPriceType({
          key: (editForm.key ?? '').trim(),
          ...common,
          name: common.name || 'Новый тип',
          sortOrder: items.length,
        });
        onSuccess?.('Тип цены создан');
      } else {
        await updatePriceType(editingId, common);
        onSuccess?.('Тип цены обновлён');
      }
      await load();
      handleCancel();
    } catch (e: any) {
      onError?.(e?.response?.data?.error || e?.message || 'Ошибка сохранения');
    } finally {
      setSaving(false);
    }
  }, [editingId, editForm, items.length, load, handleCancel, onSuccess, onError]);

  const handleDelete = useCallback(
    async (id: number, isSystem: boolean) => {
      if (isSystem) {
        onError?.('Нельзя удалить системный тип цены (standard, online)');
        return;
      }
      if (!confirm('Удалить этот тип цены?')) return;
      try {
        setSaving(true);
        await deletePriceType(id);
        onSuccess?.('Тип цены удалён');
        await load();
      } catch (e: any) {
        onError?.(e?.response?.data?.error || e?.message || 'Ошибка удаления');
      } finally {
        setSaving(false);
      }
    },
    [load, onSuccess, onError]
  );

  const handleAddNew = useCallback(() => {
    setEditingId(-1);
    setEditForm(createEmptyForm());
  }, []);

  if (loading) {
    return (
      <div className="pricing-section">
        <div className="section-header">
          <h3>Типы цен</h3>
          <p>Загрузка...</p>
        </div>
      </div>
    );
  }

  return (
    <div className="pricing-section">
      <div className="section-header">
        <h3>Типы цен</h3>
        <p>Управление тарифами, сроками готовности, каналами видимости и совместимостью со скидками юрлиц.</p>
        <div className="mt-2">
          <Button variant="primary" size="sm" onClick={handleAddNew} disabled={editingId !== null}>
            Добавить тип цены
          </Button>
        </div>
      </div>

      {editingId === -1 && (
        <div className="data-card mb-3">
          <div className="card-header">
            <div className="card-title">
              <h4>Новый тип цены</h4>
              <StatusBadge status="active" />
            </div>
            <div className="card-actions">
              <Button variant="success" size="sm" onClick={handleSave} loading={saving}>
                Сохранить
              </Button>
              <Button variant="secondary" size="sm" onClick={handleCancel}>
                Отмена
              </Button>
            </div>
          </div>
          <div className="card-content">
            <PriceTypeFields form={editForm} setForm={setEditForm} isCreate />
          </div>
        </div>
      )}

      {filteredItems.length === 0 ? (
        <EmptyState
          icon=""
          title="Нет типов цен"
          description="Типы цен загружаются из базы. Проверьте миграции."
        />
      ) : (
        <div className="data-grid">
          {filteredItems.map((item) => {
            const channels: string[] = [];
            if (item.showInCrm !== false) channels.push('CRM');
            if (item.showOnWebsite !== false) channels.push('Сайт');
            if (item.showInMiniapp !== false) channels.push('Mini App');
            const policy = item.legalDiscountPolicy ?? 'allowed';
            const applyTarget = item.applyTarget ?? 'print_only';

            return (
              <div key={item.id} className="data-card">
                <div className="card-header">
                  <div className="card-title">
                    {item.color && (
                      <span
                        aria-hidden
                        style={{
                          display: 'inline-block',
                          width: 10,
                          height: 10,
                          borderRadius: '50%',
                          backgroundColor: item.color,
                          marginRight: 6,
                        }}
                      />
                    )}
                    <h4>{item.name}</h4>
                    <StatusBadge status={item.isActive ? 'active' : 'inactive'} />
                    {item.isSystem && (
                      <span className="badge badge-secondary ms-2" title="Системный">
                        система
                      </span>
                    )}
                    {item.legalOnly && (
                      <span className="badge badge-warning ms-2" title="Только для юрлиц">
                        юрлица
                      </span>
                    )}
                    {item.isUrgent && (
                      <span className="badge badge-info ms-2" title="Срочный тариф">
                        срочно
                      </span>
                    )}
                  </div>
                  {editingId === item.id ? (
                    <div className="card-actions">
                      <Button variant="success" size="sm" onClick={handleSave} loading={saving}>
                        Сохранить
                      </Button>
                      <Button variant="secondary" size="sm" onClick={handleCancel}>
                        Отмена
                      </Button>
                    </div>
                  ) : (
                    <div className="card-actions">
                      <Button
                        variant="primary"
                        size="sm"
                        onClick={() => handleEdit(item)}
                        disabled={editingId !== null}
                      >
                        Изменить
                      </Button>
                      {!item.isSystem && (
                        <Button
                          variant="error"
                          size="sm"
                          onClick={() => handleDelete(item.id, item.isSystem)}
                          disabled={editingId !== null}
                        >
                          Удалить
                        </Button>
                      )}
                    </div>
                  )}
                </div>

                <div className="card-content">
                  {editingId === item.id ? (
                    <PriceTypeFields form={editForm} setForm={setEditForm} />
                  ) : (
                    <div className="field-group">
                      <FormField label="Ключ">
                        <span className="field-value">{item.key}</span>
                      </FormField>
                      <FormField label="Множитель">
                        <span className="field-value">{formatMultiplier(item.multiplier)}</span>
                      </FormField>
                      <FormField label="Область множителя">
                        <span className="field-value">{APPLY_TARGET_LABELS[applyTarget]}</span>
                      </FormField>
                      <FormField label="Политика скидок юрлиц">
                        <span className="field-value">{POLICY_LABELS[policy]}</span>
                      </FormField>
                      <FormField label="Каналы">
                        <span className="field-value">
                          {channels.length > 0 ? channels.join(' · ') : 'Скрыт везде'}
                          {item.legalOnly ? ' (только юрлица)' : ''}
                        </span>
                      </FormField>
                      <FormField label="Срок (дней)">
                        <span className="field-value">
                          {item.productionDays} дн.
                          {item.slaLabelCrm ? ` · CRM: ${item.slaLabelCrm}` : ''}
                          {item.slaLabelWebsite ? ` · Сайт: ${item.slaLabelWebsite}` : ''}
                        </span>
                      </FormField>
                      <FormField label="Описание">
                        <span className="field-value">{item.description || '—'}</span>
                      </FormField>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};
