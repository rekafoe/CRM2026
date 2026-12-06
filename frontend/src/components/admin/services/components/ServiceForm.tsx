import React from 'react';
import { FormField } from '../../../common';
import { BynSymbol } from '../../../ui';
import { PricingServiceType, ServiceConsumptionMode, ServiceMeterBasis } from '../../../../types/pricing';
import {
  bindingQuantityRangeInvalid,
  bindingUnitWarning,
  isBindingPerItemUnit,
} from '../utils/bindingCopy';
import './ServiceForm.css';

export interface ServiceFormState {
  name: string;
  type: PricingServiceType;
  unit: string;
  rate: string;
  isActive: boolean;
  hasVariants: boolean;
  operationType: string;
  minQuantity: string;
  maxQuantity: string;
  operatorPercent: string;
  categoryId: number | ''; // id категории послепечатной услуги (для группировки в выборе продукта)
  /** ID материала для списания при выполнении операции */
  materialId: number | '';
  /** Расход материала на единицу операции */
  qtyPerItem: string;
  /** Режим расхода материала: fixed или roll_feed */
  consumptionMode: ServiceConsumptionMode;
  /** База метража для per_meter: feed или knife_path */
  meterBasis: ServiceMeterBasis;
}

interface ServiceFormProps {
  value: ServiceFormState;
  onChange: (next: ServiceFormState) => void;
  disabled?: boolean;
  /** default — полная форма; binding — переплёт; wideformat — ШФП послепечатка */
  variant?: 'default' | 'binding' | 'wideformat';
  /** Автофокус в поле «Название» (модалка создания) */
  autoFocusName?: boolean;
  typeOptions?: Array<{ value: PricingServiceType; label: string }>;
  unitOptions?: Array<{ value: string; label: string }>;
  categories?: Array<{ id: number; name: string }>;
  /** Список материалов для выбора списания по операции */
  materials?: Array<{ id: number; name: string }>;
}

const defaultTypeOptions: Array<{ value: PricingServiceType; label: string }> = [
  { value: 'print', label: 'print' },
  { value: 'postprint', label: 'postprint' },
  { value: 'other', label: 'other' },
  { value: 'generic', label: 'generic' },
];

const defaultUnitOptions = [
  { value: 'item', label: 'шт (изделие)' },
  { value: 'sheet', label: 'лист' },
  { value: 'hour', label: 'час' },
  { value: 'm2', label: 'кв. метры (м²)' },
  { value: 'click', label: 'клик' },
  { value: 'per_cut', label: 'за рез (per_cut)' },
  { value: 'шт', label: 'шт' },
  { value: 'per_sheet', label: 'за лист (per_sheet)' },
  { value: 'per_item', label: 'за изделие (per_item)' },
  { value: 'per_m2', label: 'кв. метры (per_m2)' },
  { value: 'fixed', label: 'фикс. цена (fixed)' },
  { value: 'per_order', label: 'за заказ (per_order)' },
  { value: 'per_meter', label: 'пог. м (per_meter)' },
];

const operationTypeOptions = [
  { value: 'other', label: 'other (прочее)' },
  { value: 'print', label: 'print (печать)' },
  { value: 'laminate', label: 'laminate (ламинация)' },
  { value: 'cut', label: 'cut (резка)' },
  { value: 'plotter_cut', label: 'plotter_cut (плоттер)' },
  { value: 'fold', label: 'fold (фальцовка)' },
  { value: 'score', label: 'score (биговка)' },
  { value: 'bind', label: 'bind (переплет)' },
  { value: 'perforate', label: 'perforate (перфорация)' },
  { value: 'emboss', label: 'emboss (тиснение)' },
  { value: 'foil', label: 'foil (фольга)' },
  { value: 'varnish', label: 'varnish (лакировка)' },
  { value: 'package', label: 'package (упаковка)' },
  { value: 'design', label: 'design (дизайн)' },
  { value: 'delivery', label: 'delivery (доставка)' },
];

const consumptionModeOptions: Array<{ value: ServiceConsumptionMode; label: string }> = [
  { value: 'fixed', label: 'fixed (qty_per_item × units)' },
  { value: 'roll_feed', label: 'roll_feed (подача рулона)' },
];

const meterBasisOptions: Array<{ value: ServiceMeterBasis; label: string }> = [
  { value: 'feed', label: 'feed (подача по раскладке)' },
  { value: 'knife_path', label: 'площадь изделий, м²' },
];

const inputClass = 'form-input w-full';

const ServiceForm: React.FC<ServiceFormProps> = ({
  value,
  onChange,
  disabled = false,
  variant = 'default',
  autoFocusName = false,
  typeOptions = defaultTypeOptions,
  unitOptions = defaultUnitOptions,
  categories = [],
  materials = [],
}) => {
  const updateField = <K extends keyof ServiceFormState>(field: K, fieldValue: ServiceFormState[K]) => {
    onChange({ ...value, [field]: fieldValue });
  };

  const isBinding = variant === 'binding';
  const isWideFormat = variant === 'wideformat';
  const showMaterialConsumption = !isBinding && materials.length > 0 && value.materialId !== '';
  const showMeterBasis = value.consumptionMode === 'roll_feed' || value.unit === 'per_meter';
  const rangeInvalid = isBinding && bindingQuantityRangeInvalid(value.minQuantity, value.maxQuantity);
  const unitWarning = isBinding ? bindingUnitWarning(value.unit) : null;
  const quantityClass = rangeInvalid ? `${inputClass} service-form-input--invalid` : inputClass;

  return (
    <div className="service-form-grid">
      {isWideFormat && (
        <div className="service-form-binding-hint service-form__full" role="status">
          <strong>ШФП послепечатка</strong>
          <span className="service-form-binding-hint__muted">
            Ламинация: тариф за пог. м подачи рулона (per_meter). После создания добавьте варианты по ширинам и
            привяжите рулоны со склада — в селекте материала видна ширина в мм. Печать считается отдельно в м².
          </span>
        </div>
      )}
      <div className="service-form__full">
        <FormField label="Название" required>
          <input
            className={inputClass}
            value={value.name}
            disabled={disabled}
            autoFocus={autoFocusName}
            autoComplete="off"
            placeholder={
              isBinding
                ? 'Например: Брошюровка на скобу'
                : isWideFormat
                  ? 'Например: Ламинация рулонная'
                  : 'Название услуги'
            }
            onChange={(e) => updateField('name', e.target.value)}
          />
        </FormField>
      </div>
      {isBinding && <p className="service-form-operation">Операция: переплёт</p>}
      {(isBinding || categories.length > 0) && !isWideFormat && (
        <div className="service-form__full">
          <FormField label="Категория" help={isBinding ? 'Группировка списка, не операция' : 'Группировка в выборе продукта и калькуляторе'}>
            <select
              className={inputClass}
              value={value.categoryId === '' ? '' : value.categoryId}
              disabled={disabled}
              onChange={(e) => updateField('categoryId', e.target.value === '' ? '' : Number(e.target.value))}
            >
              <option value="">— Без категории</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </FormField>
        </div>
      )}
      {!isBinding && categories.length > 0 && isWideFormat && (
        <div className="service-form__full">
          <FormField label="Категория" help="Группировка в выборе продукта и калькуляторе">
            <select
              className={inputClass}
              value={value.categoryId === '' ? '' : value.categoryId}
              disabled={disabled}
              onChange={(e) => updateField('categoryId', e.target.value === '' ? '' : Number(e.target.value))}
            >
              <option value="">— Без категории</option>
              {categories.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </FormField>
        </div>
      )}
      {!isBinding && (
        <div className="service-form__row">
          <FormField label="Тип" help="print — печать, postprint — послепечатные, other — прочее">
            <select
              className={inputClass}
              value={value.type}
              disabled={disabled}
              onChange={(e) => updateField('type', e.target.value as PricingServiceType)}
            >
              {typeOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </FormField>
          <FormField label="Тип операции" help="laminate, cut, bind и т.д. — для расчёта и отчётов">
            <select
              className={inputClass}
              value={value.operationType || 'other'}
              disabled={disabled}
              onChange={(e) => updateField('operationType', e.target.value)}
            >
              {operationTypeOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </FormField>
        </div>
      )}
      <div className="service-form__full">
        {isBinding ? (
          <FormField
            label="Варианты"
            help="Одна цена — без дерева. В дереве цена, материал и страницы только на листе, не на группе."
          >
            <select
              className={inputClass}
              value={value.hasVariants ? 'complex' : 'simple'}
              disabled={disabled}
              onChange={(e) => updateField('hasVariants', e.target.value === 'complex')}
            >
              <option value="simple">Одна цена</option>
              <option value="complex">Дерево: вид → тип → лист</option>
            </select>
          </FormField>
        ) : (
          <FormField label="Тип услуги" help="Простая — без вариантов, сложная — с вариантами (ламинация, плотность и т.п.)">
            <select
              className={inputClass}
              value={value.hasVariants ? 'complex' : 'simple'}
              disabled={disabled}
              onChange={(e) => updateField('hasVariants', e.target.value === 'complex')}
            >
              <option value="simple">Простая</option>
              <option value="complex">Сложная</option>
            </select>
          </FormField>
        )}
      </div>
      <div className="service-form__row">
        {isBinding ? (
          <FormField label="Единица цены">
            {unitWarning && (
              <div className="service-form-unit-warn" role="status">
                <p>{unitWarning}</p>
                <button
                  type="button"
                  className="service-form-unit-warn__button"
                  disabled={disabled}
                  onClick={() => updateField('unit', 'per_item')}
                >
                  Считать за изделие
                </button>
              </div>
            )}
            {isBindingPerItemUnit(value.unit) && (
              <p className="service-form-unit-fixed">За изделие. Сумма = ставка × тираж × количество переплётов из шаблона.</p>
            )}
          </FormField>
        ) : (
          <FormField
            label="Единица"
            help={
              isWideFormat
                ? 'Для ШФП-ламинации: per_meter — за пог. м подачи; печать — отдельно в м²'
                : 'per_item, per_sheet, per_cut, fixed…'
            }
          >
            <select
              className={inputClass}
              value={value.unit}
              disabled={disabled}
              onChange={(e) => updateField('unit', e.target.value)}
            >
              {unitOptions.map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label}
                </option>
              ))}
            </select>
          </FormField>
        )}
        <FormField label={<>Цена (<BynSymbol />) *</>} required>
          <input
            type="number"
            step="0.01"
            min="0"
            className={inputClass}
            value={value.rate}
            disabled={disabled}
            onChange={(e) => updateField('rate', e.target.value)}
            placeholder="0"
          />
        </FormField>
      </div>
      <div className="service-form__row">
        <FormField label={isBinding ? 'Тираж заказа, от' : 'Мин. тираж'}>
          <input
            type="number"
            min="1"
            className={quantityClass}
            value={value.minQuantity}
            disabled={disabled}
            aria-invalid={rangeInvalid || undefined}
            onChange={(e) => updateField('minQuantity', e.target.value)}
            placeholder="1"
          />
        </FormField>
        <FormField label={isBinding ? 'Тираж заказа, до' : 'Макс. тираж'}>
          <input
            type="number"
            min="1"
            className={quantityClass}
            value={value.maxQuantity}
            disabled={disabled}
            aria-invalid={rangeInvalid || undefined}
            onChange={(e) => updateField('maxQuantity', e.target.value)}
            placeholder={isBinding ? 'без потолка' : 'без ограничений'}
          />
        </FormField>
      </div>
      {isBinding && (
        <p className={`service-form-quantity-hint${rangeInvalid ? ' service-form-quantity-hint--invalid' : ''}`}>
          {rangeInvalid
            ? '„от“ больше „до“'
            : 'Штук в заказе. Пустое „до“ — без потолка. Это не страницы брошюры.'}
        </p>
      )}
      <div className="service-form__full">
        <FormField
          label="Процент оператора (%)"
          help={
            isBinding
              ? 'Доля в ЗП оператора, в цену переплёта не входит'
              : 'Доля в ЗП оператора от суммы позиции'
          }
        >
          <input
            type="number"
            step="0.1"
            min="0"
            max="100"
            className={inputClass}
            value={value.operatorPercent || ''}
            disabled={disabled}
            onChange={(e) => updateField('operatorPercent', e.target.value)}
            placeholder="0"
          />
        </FormField>
      </div>
      {isBinding ? (
        <div className="service-form__full service-form-writeoff">
          <p className="service-form-writeoff__title">Списание</p>
          <div className="service-form__row">
            <FormField label="Материал">
              <select
                className={inputClass}
                value={value.materialId === '' ? '' : value.materialId}
                disabled={disabled}
                onChange={(e) => updateField('materialId', e.target.value === '' ? '' : Number(e.target.value))}
              >
                <option value="">Без списания</option>
                {materials.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </FormField>
            <FormField label="Норма на изделие">
              <input
                type="number"
                step="0.01"
                min="0"
                className={inputClass}
                value={value.qtyPerItem}
                disabled={disabled}
                onChange={(e) => updateField('qtyPerItem', e.target.value)}
                placeholder="1"
              />
            </FormField>
          </div>
          {value.consumptionMode === 'roll_feed' && (
            <p className="service-form-roll-note">
              Сохранён режим рулона. Для переплёта он не используется, расход — норма на изделие.
            </p>
          )}
        </div>
      ) : (
        materials.length > 0 && (
          <>
            <div className="service-form__row">
              <FormField label="Материал для списания" help="Со склада при выполнении операции">
                <select
                  className={inputClass}
                  value={value.materialId === '' ? '' : value.materialId}
                  disabled={disabled}
                  onChange={(e) => updateField('materialId', e.target.value === '' ? '' : Number(e.target.value))}
                >
                  <option value="">— Без списания</option>
                  {materials.map((m) => (
                    <option key={m.id} value={m.id}>
                      {m.name}
                    </option>
                  ))}
                </select>
              </FormField>
              <FormField label="Расход на ед." help="Норма на одну единицу операции">
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  className={inputClass}
                  value={value.qtyPerItem}
                  disabled={disabled}
                  onChange={(e) => updateField('qtyPerItem', e.target.value)}
                  placeholder="1"
                />
              </FormField>
            </div>
            {showMaterialConsumption && (
              <div className="service-form__row">
                <FormField
                  label="Режим расхода"
                  help="fixed — по units операции; roll_feed — по подаче рулона"
                >
                  <select
                    className={inputClass}
                    value={value.consumptionMode}
                    disabled={disabled}
                    onChange={(e) => updateField('consumptionMode', e.target.value as ServiceConsumptionMode)}
                  >
                    {consumptionModeOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </FormField>
                <FormField
                  label="База metering"
                  help="Для per_meter и roll_feed: обычно feed для рулонной ламинации"
                >
                  <select
                    className={inputClass}
                    value={value.meterBasis}
                    disabled={disabled || !showMeterBasis}
                    onChange={(e) => updateField('meterBasis', e.target.value as ServiceMeterBasis)}
                  >
                    {meterBasisOptions.map((option) => (
                      <option key={option.value} value={option.value}>
                        {option.label}
                      </option>
                    ))}
                  </select>
                </FormField>
              </div>
            )}
          </>
        )
      )}
      <label className="service-form__full inline-flex items-center gap-2 text-sm text-gray-600">
        <input
          type="checkbox"
          checked={value.isActive}
          disabled={disabled}
          onChange={(e) => updateField('isActive', e.target.checked)}
        />
        Активна
      </label>
    </div>
  );
};

export default ServiceForm;
