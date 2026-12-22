import React, { useMemo, useRef, useEffect } from 'react';
import { getProductionDaysByPriceType, getProductionTimeLabelFromDays } from '../utils/time';
import { usePriceTypes } from '../../../hooks/usePriceTypes';
import { getEffectiveAllowedPriceTypes } from '../utils/simplifiedConfig';
import { sheetBlockPriceTypeMultiplier, usesBlockSheets } from '../../../utils/boundProductPreset';

const formatMultiplier = (m: number) => {
  if (m >= 1) return `×${m} (+${((m - 1) * 100).toFixed(0)}%)`;
  return `×${m} (−${((1 - m) * 100).toFixed(1)}%)`;
};

interface Props {
  specs: { priceType: string; customerType: string; pages?: number; productionDays?: number; typeId?: number } & Record<string, any>;
  updateSpecs: (updates: Record<string, any>, instant?: boolean) => void;
  backendProductSchema: any | null;
  /** Подтип simplified: ограничение allowed_price_types из typeConfigs */
  subtypeIdForPriceTypes?: number | null;
  /** Страницы уже в ParamsSection (multi_page / simplified.pages) */
  hidePagesField?: boolean;
  /** Срок задаёт тип цены, отдельный список не нужен. */
  hideLeadTime?: boolean;
}

export const AdvancedSettingsSection: React.FC<Props> = ({
  specs,
  updateSpecs,
  backendProductSchema,
  subtypeIdForPriceTypes = null,
  hidePagesField = false,
  hideLeadTime = false,
}) => {
  const isLegalCustomer = specs.customerType === 'legal';
  const { priceTypes } = usePriceTypes({
    activeOnly: true,
    channel: 'crm',
    includeLegalOnly: true,
  });
  const visiblePriceTypes = useMemo(() => {
    if (isLegalCustomer) return priceTypes;
    return priceTypes.filter((pt) => !pt.legalOnly);
  }, [priceTypes, isLegalCustomer]);

  const productConstraint = useMemo(() => {
    const arr = backendProductSchema?.constraints?.allowed_price_types;
    return Array.isArray(arr) ? arr.filter((k: unknown): k is string => typeof k === 'string' && k.length > 0) : [];
  }, [backendProductSchema?.constraints?.allowed_price_types]);

  const intersectedKeys = useMemo(() => {
    const typeId = subtypeIdForPriceTypes ?? specs.typeId ?? null;
    const sim = backendProductSchema?.template?.simplified;
    let subtypeAllowed: string[] | undefined;
    if (typeId != null && sim?.typeConfigs?.[String(typeId)]?.allowed_price_types) {
      const raw = sim.typeConfigs[String(typeId)].allowed_price_types;
      subtypeAllowed = Array.isArray(raw) ? raw.filter((k: unknown): k is string => typeof k === 'string') : undefined;
    }
    return getEffectiveAllowedPriceTypes({ productAllowed: productConstraint, subtypeAllowed });
  }, [
    productConstraint,
    backendProductSchema?.template?.simplified,
    subtypeIdForPriceTypes,
    specs.typeId,
  ]);

  const allowedKeys = useMemo(() => {
    const visibleSet = new Set(visiblePriceTypes.map((pt) => pt.key));
    if (intersectedKeys.length > 0) {
      return visiblePriceTypes.length > 0
        ? intersectedKeys.filter((k) => visibleSet.has(k))
        : intersectedKeys;
    }
    if (productConstraint.length === 0) {
      return visiblePriceTypes.filter((pt) => pt.isActive).map((pt) => pt.key);
    }
    return [];
  }, [intersectedKeys, productConstraint, visiblePriceTypes]);

  const priceTypeOptions = useMemo(() => {
    const byKey = new Map(visiblePriceTypes.map((pt) => [pt.key, pt]));
    const simplified = backendProductSchema?.template?.simplified;
    const sheetBlock = usesBlockSheets(simplified?.multiPageStructure);
    const productMultipliers = simplified?.price_type_multipliers as Record<string, number> | undefined;
    return allowedKeys
      .map((key) => {
        const pt = byKey.get(key);
        if (!pt) return { key, label: key };
        const custom = productMultipliers?.[key];
        const configured = custom != null && Number.isFinite(Number(custom)) ? Number(custom) : undefined;
        const sheetDefault = sheetBlock ? sheetBlockPriceTypeMultiplier(key, productMultipliers) : undefined;
        const multiplier = configured ?? sheetDefault ?? pt.multiplier;
        const b2bSuffix = pt.legalOnly ? ' (юрлица)' : '';
        return { key: pt.key, label: `${pt.name}${b2bSuffix} (${formatMultiplier(multiplier)})` };
      })
      .filter((o) => o);
  }, [visiblePriceTypes, allowedKeys, backendProductSchema?.template?.simplified]);

  const currentPriceType = specs.priceType ?? '';
  const isValidPriceType = allowedKeys.length > 0 && allowedKeys.includes(currentPriceType);
  const schemaFields = backendProductSchema?.fields || [];
  const hasExtraChecks = ['magnetic', 'cutting', 'folding', 'roundCorners'].some((name) =>
    schemaFields.some((field: { name?: string }) => field.name === name),
  );
  const effectivePriceType = isValidPriceType ? currentPriceType : (allowedKeys[0] ?? '');
  const prevEffectiveRef = useRef(effectivePriceType);

  useEffect(() => {
    if (allowedKeys.length === 0) return;
    if (!isValidPriceType && currentPriceType !== effectivePriceType && prevEffectiveRef.current !== effectivePriceType) {
      prevEffectiveRef.current = effectivePriceType;
      updateSpecs({ priceType: effectivePriceType }, true);
    }
  }, [allowedKeys.length, isValidPriceType, currentPriceType, effectivePriceType, updateSpecs]);

  return (
    <div className="form-section advanced-settings compact">
      <h3>Настройки</h3>
      <div className="advanced-grid compact">
        <div className="param-group param-group--narrow">
          <label>Тип цены</label>
          <select
            value={effectivePriceType}
            onChange={(e) => updateSpecs({ priceType: e.target.value }, true)}
            className="form-control"
            disabled={allowedKeys.length === 0}
          >
            {allowedKeys.length === 0 ? (
              <option value="">Нет доступных типов цен</option>
            ) : (
              priceTypeOptions.map((opt) => (
                <option key={opt.key} value={opt.key}>{opt.label}</option>
              ))
            )}
          </select>
        </div>

        {!hideLeadTime && (
        <div className="param-group param-group--narrow">
          <label>Срок изготовления</label>
          <select
            value={specs.productionDays ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              updateSpecs({ productionDays: v === '' ? undefined : Number(v) }, true);
            }}
            className="form-control"
          >
            <option value="">По типу цены ({getProductionTimeLabelFromDays(getProductionDaysByPriceType(specs.priceType, priceTypes))})</option>
            <option value={1}>1 день</option>
            <option value={2}>2 дня</option>
            <option value={3}>3 дня</option>
            <option value={5}>5 дней</option>
            <option value={7}>7 дней</option>
          </select>
        </div>
        )}

        {!hidePagesField &&
          Array.isArray((backendProductSchema?.fields || []).find((f: any) => f.name === 'pages')?.enum) && (
          <div className="param-group">
            <label>Страниц:</label>
            <select
              value={specs.pages || 4}
              onChange={(e) => updateSpecs({ pages: parseInt(e.target.value) }, true)} //  instant
              className="form-control"
            >
              {((backendProductSchema?.fields || []).find((f: any) => f.name === 'pages')?.enum || []).map((pages: number) => (
                <option key={pages} value={pages}>{pages} стр.</option>
              ))}
            </select>
          </div>
        )}

        {hasExtraChecks ? (
        <div className="param-group checkbox-group">
          {(backendProductSchema?.fields || []).some((f: any) => f.name === 'magnetic') && (
            <label>
              <input
                type="checkbox"
                checked={!!specs.magnetic}
                onChange={(e) => updateSpecs({ magnetic: e.target.checked }, true)} //  instant для checkbox
              />
              Магнитные
            </label>
          )}
          {(backendProductSchema?.fields || []).some((f: any) => f.name === 'cutting') && (
            <label title={specs.cutting_required ? 'Резка обязательна для этого подтипа' : undefined}>
              <input
                type="checkbox"
                checked={!!specs.cutting}
                disabled={!!specs.cutting_required}
                onChange={(e) => !specs.cutting_required && updateSpecs({ cutting: e.target.checked }, true)}
              />
              Резка
            </label>
          )}
          {(backendProductSchema?.fields || []).some((f: any) => f.name === 'folding') && (
            <label>
              <input
                type="checkbox"
                checked={!!specs.folding}
                onChange={(e) => updateSpecs({ folding: e.target.checked }, true)} //  instant
              />
              Фальцовка
            </label>
          )}
          {(backendProductSchema?.fields || []).some((f: any) => f.name === 'roundCorners') && (
            <label>
              <input
                type="checkbox"
                checked={!!specs.roundCorners}
                onChange={(e) => updateSpecs({ roundCorners: e.target.checked }, true)} //  instant
              />
              Скругление углов
            </label>
          )}
        </div>
        ) : null}
      </div>
    </div>
  );
};


