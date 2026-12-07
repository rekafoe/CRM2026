import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getProductTemplateConfig } from '../../../services/products';
import { useProductDirectoryStore } from '../../../stores/productDirectoryStore';
import { AppIcon } from '../../../components/ui/AppIcon';
import {
  getEffectiveConfig,
  type ProductTypeVariant,
  type SimplifiedConfig,
  type SimplifiedSizeConfig,
} from '../../../features/productTemplate/hooks/useProductTemplate';
import { parseSimplifiedFromConfig } from './designTemplateProductConfig';
import './DesignTemplateBindingsPanel.css';

export type MultiProductBindValue = {
  productId: string;
  typeIds: string[];
  sizeId: string;
  sizeIdsByType: Record<string, string>;
};

type TypeSizeTarget = {
  typeId: number;
  typeName: string;
  size: SimplifiedSizeConfig;
};

type SizeOption = {
  id: string;
  label: string;
  sizeIdsByType: Record<string, string>;
};

const sizeGroupKey = (size: SimplifiedSizeConfig) => {
  const sides = [Number(size.width_mm), Number(size.height_mm)].sort((a, b) => a - b);
  return `${sides[0]}x${sides[1]}`;
};

export const DesignTemplateMultiProductBindField: React.FC<{
  value: MultiProductBindValue;
  onChange: (value: MultiProductBindValue) => void;
}> = ({ value, onChange }) => {
  const products = useProductDirectoryStore((state) => state.products);
  const initializeDirectory = useProductDirectoryStore((state) => state.initialize);
  const [simplified, setSimplified] = useState<SimplifiedConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  useEffect(() => {
    void initializeDirectory();
  }, [initializeDirectory]);

  const loadConfig = useCallback(async (productId: number) => {
    setConfigLoading(true);
    setConfigError(null);
    try {
      const config = await getProductTemplateConfig(productId);
      const parsed = parseSimplifiedFromConfig(config?.config_data as Record<string, unknown> | undefined);
      if (!parsed) {
        setSimplified(null);
        setConfigError('У продукта нет simplified-конфига с размерами.');
      } else {
        setSimplified(parsed);
      }
    } catch {
      setSimplified(null);
      setConfigError('Не удалось загрузить продукт.');
    } finally {
      setConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    const productId = value.productId.trim() ? Number(value.productId) : NaN;
    if (!Number.isFinite(productId)) {
      setSimplified(null);
      setConfigError(null);
      return;
    }
    void loadConfig(productId);
  }, [value.productId, loadConfig]);

  const types: ProductTypeVariant[] = useMemo(() => simplified?.types ?? [], [simplified]);

  const changeTypes = (typeIds: string[]) => {
    onChange({ ...value, typeIds, sizeId: '', sizeIdsByType: {} });
  };

  useEffect(() => {
    if (!value.productId || types.length === 0) return;
    const valid = value.typeIds.filter((id) => types.some((type) => String(type.id) === id));
    if (valid.length > 0 && valid.length === value.typeIds.length) return;
    const fallback = types.find((type) => type.default) ?? types[0];
    changeTypes(valid.length > 0 ? valid : [String(fallback.id)]);
  }, [types, value.productId]);

  const targets = useMemo<TypeSizeTarget[]>(() => {
    if (!simplified) return [];
    return value.typeIds.flatMap((typeId) => {
      const numericId = Number(typeId);
      const type = types.find((item) => Number(item.id) === numericId);
      const config = getEffectiveConfig(simplified, simplified.types?.length ? numericId : null);
      return (config?.sizes ?? []).map((size) => ({
        typeId: numericId,
        typeName: type?.name || `Подтип ${typeId}`,
        size,
      }));
    });
  }, [simplified, types, value.typeIds]);

  const sizeOptions = useMemo<SizeOption[]>(() => {
    const groups = new Map<string, SizeOption>();
    for (const target of targets) {
      const key = sizeGroupKey(target.size);
      const dimensions = `${target.size.width_mm}×${target.size.height_mm} мм`;
      const baseLabel = target.size.label || dimensions;
      const existing = groups.get(key);
      if (existing) {
        existing.sizeIdsByType[String(target.typeId)] = String(target.size.id);
      } else {
        groups.set(key, {
          id: String(target.size.id),
          label: baseLabel === dimensions ? baseLabel : `${baseLabel} · ${dimensions}`,
          sizeIdsByType: { [String(target.typeId)]: String(target.size.id) },
        });
      }
    }
    return Array.from(groups.values());
  }, [targets]);

  const selectedSize = sizeOptions.find((option) => option.id === value.sizeId);

  return (
    <div className="design-multi-product-bind">
      <div className="design-bindings-filters">
        <label className="design-bindings-filter design-bindings-filter--product">
          <span className="design-bindings-filter__label">Продукт</span>
          <select
            value={value.productId}
            onChange={(event) => onChange({ productId: event.target.value, typeIds: [], sizeId: '', sizeIdsByType: {} })}
          >
            <option value="">— выберите продукт —</option>
            {products.map((product) => (
              <option key={product.id} value={String(product.id)}>{product.name}</option>
            ))}
          </select>
        </label>

        {value.productId && types.length > 0 && (
          <details className="design-bindings-type-picker">
            <summary>
              <span className="design-bindings-filter__label">Подтипы</span>
              <span className="design-bindings-type-picker__value">
                <strong>{value.typeIds.length} из {types.length}</strong>
                <AppIcon name="arrow-down" size="xs" />
              </span>
            </summary>
            <div className="design-bindings-type-picker__menu">
              {types.map((type) => (
                <label key={type.id} className="design-bindings-type-option">
                  <input
                    type="checkbox"
                    checked={value.typeIds.includes(String(type.id))}
                    onChange={(event) => {
                      const id = String(type.id);
                      const next = new Set(value.typeIds);
                      if (event.target.checked) next.add(id);
                      else next.delete(id);
                      changeTypes(Array.from(next));
                    }}
                  />
                  <span>{type.name}</span>
                </label>
              ))}
            </div>
          </details>
        )}

        {value.productId && types.length > 0 && (
          <label className="design-bindings-filter">
            <span className="design-bindings-filter__label">Размер</span>
            <select
              value={selectedSize?.id ?? ''}
              onChange={(event) => {
                const option = sizeOptions.find((item) => item.id === event.target.value);
                onChange({
                  ...value,
                  sizeId: option?.id ?? '',
                  sizeIdsByType: option?.sizeIdsByType ?? {},
                });
              }}
            >
              <option value="">— выберите размер —</option>
              {sizeOptions.map((option) => (
                <option key={option.id} value={option.id}>{option.label}</option>
              ))}
            </select>
          </label>
        )}
      </div>

      {types.length > 1 && value.typeIds.length > 0 && (
        <div className="design-bindings-selected" aria-label="Выбранные подтипы">
          {types.filter((type) => value.typeIds.includes(String(type.id))).map((type) => (
            <span key={type.id} className="design-bindings-selected__chip">
              {type.name}
              <button
                type="button"
                title={`Убрать «${type.name}»`}
                aria-label={`Убрать «${type.name}»`}
                onClick={() => changeTypes(value.typeIds.filter((id) => id !== String(type.id)))}
              >
                <AppIcon name="x" size="xs" />
              </button>
            </span>
          ))}
        </div>
      )}

      {configLoading && <p className="design-product-bind-field__hint">Загрузка конфига продукта…</p>}
      {configError && <p className="design-product-bind-field__error">{configError}</p>}
      {value.productId && !configLoading && !configError && sizeOptions.length === 0 && simplified && (
        <p className="design-product-bind-field__hint">Нет размеров у выбранных подтипов.</p>
      )}
    </div>
  );
};
