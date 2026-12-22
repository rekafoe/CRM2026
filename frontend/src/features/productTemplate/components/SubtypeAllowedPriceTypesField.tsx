import React, { useMemo } from 'react';
import { usePriceTypes } from '../../../hooks/usePriceTypes';
import type { PriceType } from '../../../types/pricing';
import { subtypePriceTypesMatchProduct } from '../../../components/calculator/utils/simplifiedConfig';

const formatMultiplier = (m: number) => {
  if (m >= 1) return `×${m} (+${((m - 1) * 100).toFixed(0)}%)`;
  return `×${m} (−${((1 - m) * 100).toFixed(1)}%)`;
};

function sameKeySet(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const s = new Set(a);
  return b.every((k) => s.has(k));
}

function visibilityHint(pt: PriceType): string {
  const parts: string[] = [];
  if (pt.legalOnly) parts.push('Юрлица');
  if (pt.showInCrm !== false) parts.push('CRM');
  if (pt.showOnWebsite !== false && !pt.legalOnly) parts.push('Сайт');
  if (pt.showInMiniapp !== false && !pt.legalOnly) parts.push('Mini App');
  return parts.join(' · ');
}

interface SubtypeAllowedPriceTypesFieldProps {
  productAllowedKeys: string[];
  subtypeExplicit: string[] | undefined;
  onChange: (next: string[] | undefined) => void;
}

export const SubtypeAllowedPriceTypesField: React.FC<SubtypeAllowedPriceTypesFieldProps> = ({
  productAllowedKeys,
  subtypeExplicit,
  onChange,
}) => {
  const { priceTypes, loading } = usePriceTypes({ activeOnly: true });

  const catalogActiveKeys = useMemo(
    () => priceTypes.filter((pt) => pt.isActive).map((pt) => pt.key),
    [priceTypes]
  );

  const productOrder = useMemo(() => {
    const fromProduct = productAllowedKeys.filter((k) => typeof k === 'string' && k.length > 0);
    if (fromProduct.length > 0) return fromProduct;
    return catalogActiveKeys;
  }, [productAllowedKeys, catalogActiveKeys]);

  const options = useMemo(() => {
    const set = new Set(productOrder);
    return priceTypes.filter((pt) => pt.isActive && set.has(pt.key));
  }, [priceTypes, productOrder]);

  const effectiveSelected = useMemo(() => {
    if (subtypeExplicit?.length) {
      const subSet = new Set(subtypeExplicit);
      const intersected = productOrder.filter((k) => subSet.has(k));
      return intersected.length > 0 ? intersected : productOrder;
    }
    return productOrder;
  }, [subtypeExplicit, productOrder]);

  const toggle = (key: string) => {
    const has = effectiveSelected.includes(key);
    let next: string[];
    if (has) {
      next = effectiveSelected.filter((k) => k !== key);
      if (next.length === 0) return;
    } else {
      next = [...effectiveSelected, key];
    }
    const ordered = productOrder.filter((k) => next.includes(k));
    const productPool = productAllowedKeys.filter((k) => typeof k === 'string' && k.length > 0);
    const matchesFullPool =
      productPool.length > 0
        ? subtypePriceTypesMatchProduct(ordered, productPool)
        : sameKeySet(ordered, catalogActiveKeys);
    if (matchesFullPool) onChange(undefined);
    else onChange(ordered);
  };

  if (loading) {
    return <p className="subtype-price-types-field__hint">Загрузка типов цен…</p>;
  }

  if (options.length === 0) {
    return (
      <p className="subtype-price-types-field__hint">
        Нет активных типов цен в справочнике. Добавьте их в разделе ценообразования.
      </p>
    );
  }

  return (
    <div className="subtype-price-types-field" role="group" aria-label="Типы цен для подтипа">
      {options.map((pt) => {
        const checked = effectiveSelected.includes(pt.key);
        const hint = visibilityHint(pt);
        return (
          <label
            key={pt.key}
            title={hint || undefined}
            className={`subtype-price-types-field__chip${checked ? ' subtype-price-types-field__chip--checked' : ''}`}
          >
            <input
              type="checkbox"
              checked={checked}
              onChange={() => toggle(pt.key)}
              disabled={pt.isSystem && checked && effectiveSelected.length <= 1}
            />
            <span className="subtype-price-types-field__chip-text">
              <span className="subtype-price-types-field__name">{pt.name}</span>
              <span className="subtype-price-types-field__sep" aria-hidden>
                ·
              </span>
              <span className="subtype-price-types-field__mult">{formatMultiplier(pt.multiplier)}</span>
              {pt.legalOnly && (
                <span className="subtype-price-types-field__b2b" style={{ marginLeft: 4, fontSize: 10, opacity: 0.8 }}>
                  (юрлица)
                </span>
              )}
            </span>
          </label>
        );
      })}
    </div>
  );
};
