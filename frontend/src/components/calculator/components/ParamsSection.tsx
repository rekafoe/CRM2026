import React, { useState, useEffect } from 'react';
import { AppIcon } from '../../ui/AppIcon';
import { readBindingPagesLimits } from '../../../utils/multipageBinding';
import {
  isMultipageLikeProduct,
  resolveCalculatorPagesBounds,
  resolveMultipageMinQty,
} from '../../../utils/multipageProduct';
import {
  BindingVariantSelector,
  bindingCalculatorIssue,
  formatBindingProductPagesHint,
} from './BindingVariantSelector';
import { CoverLaminationField } from './CoverLaminationField';
import { CustomPagesField } from './CustomPagesField';
import {
  SHEET_BLOCK_MAX_SHEETS,
  coverPrintChoiceToSides,
  springTotalPages,
  type CoverPrintChoice,
} from '../../../utils/boundProductPreset';
import { resolveCustomTrimAnchorSizeId } from '../utils/simplifiedConfig';

export interface ParamsSectionSpecs {
  productType: string;
  format: string;
  quantity: number;
  sides: 1 | 2;
  size_id?: number | string;
  pages?: number | null;
  notebook_sheets?: number | null;
  cover_print?: CoverPrintChoice | null;
  cover_lamination_service_id?: number | null;
  cover_lamination_variant_id?: number | null;
}

interface ParamsSectionProps {
  specs: ParamsSectionSpecs;
  availableFormats: string[];
  validationErrors: Record<string, string>;
  isCustomFormat: boolean;
  customFormat: { width: string; height: string };
  setIsCustomFormat: (v: boolean) => void;
  setCustomFormat: (updater: (prev: { width: string; height: string }) => { width: string; height: string }) => void;
  updateSpecs: (updates: Partial<any>, instant?: boolean) => void; //  Добавили instant параметр
  schema?: { 
    fields?: Array<{ name: string; type?: string; enum?: any[]; label?: string; required?: boolean; min?: number; max?: number; placeholder?: string }>; 
    template?: { simplified?: { sizes?: Array<{ id: string; label: string; width_mm: number; height_mm: number }> } } | null;
  } | null;
  /** Размеры текущего типа продукта (если у продукта есть типы — подставляются из модалки) */
  effectiveSizes?: Array<{ id: string; label?: string; width_mm: number; height_mm: number; min_qty?: number; max_qty?: number; print_prices?: Array<{ tiers?: Array<{ min_qty?: number }> }> }>;
  /** Штук на листе — для подсказки «следующее изменение цены» */
  itemsPerSheet?: number;
  /** Страницы из шаблона (подтип/корень): options, allowCustom, min/max/step */
  effectivePages?: {
    options?: number[];
    default?: number;
    allowCustom?: boolean;
    min?: number;
    max?: number;
    step?: number;
  };
  /** multi_page: всегда ручной ввод страниц (пресеты — быстрый выбор) */
  isMultiPageProduct?: boolean;
  /** Переплёт для multi_page: услуга из шаблона + варианты из API */
  bindingServiceId?: number;
  bindingVariants?: Array<{
    id: number;
    variantName?: string;
    variant_name?: string;
    parentVariantId?: number | string | null;
    isActive?: boolean;
    parameters?: unknown;
  }>;
  bindingVariantLocked?: boolean;
  bindingVariantId?: number;
  onBindingVariantChange?: (variantId: number | undefined) => void;
  hideSimplifiedSizeSelect?: boolean;
  /** Готовая крышка или блокнот: сырое поле «Страницы» не показываем. */
  hidePages?: boolean;
  /** Блокнот на пружине: листы блока вместо 102 страниц. */
  showBlockSheets?: boolean;
  /** Блокнот: «только снаружи» / «с двух сторон». */
  showCoverPrint?: boolean;
}

export const ParamsSection: React.FC<ParamsSectionProps> = ({
  specs,
  availableFormats,
  validationErrors,
  isCustomFormat,
  customFormat,
  setIsCustomFormat,
  setCustomFormat,
  updateSpecs,
  schema,
  effectiveSizes: effectiveSizesProp,
  itemsPerSheet,
  effectivePages: effectivePagesProp,
  isMultiPageProduct = false,
  bindingServiceId,
  bindingVariants = [],
  bindingVariantLocked = false,
  bindingVariantId,
  onBindingVariantChange,
  hideSimplifiedSizeSelect = false,
  hidePages = false,
  showBlockSheets = false,
  showCoverPrint = false,
}) => {
  const selectedBindingVariant =
    bindingVariantId != null
      ? bindingVariants.find((v) => v.id === bindingVariantId)
      : undefined;
  const bindingIssue = bindingCalculatorIssue({
    variants: bindingVariants,
    variantId: bindingVariantId,
    locked: bindingVariantLocked,
  });
  const bindingPagesHint =
    bindingIssue.kind === 'ok' && selectedBindingVariant && selectedBindingVariant.isActive !== false
      ? formatBindingProductPagesHint(readBindingPagesLimits(selectedBindingVariant.parameters))
      : null;

  const hasField = (name: string) => !!schema?.fields?.some(f => f.name === name);
  const getEnum = (name: string): any[] => schema?.fields?.find(f => f.name === name)?.enum || [];
  const getLabel = (name: string, fallback: string) => schema?.fields?.find(f => f.name === name)?.label || fallback;
  const isRequired = (name: string) => !!schema?.fields?.find(f => f.name === name)?.required;
  const getMin = (name: string) => schema?.fields?.find(f => f.name === name)?.min;
  const getMax = (name: string) => schema?.fields?.find(f => f.name === name)?.max;
  const getPlaceholder = (name: string, fb: string) => schema?.fields?.find(f => f.name === name)?.placeholder || fb;
  // Размеры: при наличии effectiveSizes (типы продукта) используем их, иначе из схемы
  const simplifiedSizes = Array.isArray(effectiveSizesProp) && effectiveSizesProp.length > 0
    ? effectiveSizesProp
    : schema?.template?.simplified?.sizes;
  const isSimplifiedProduct = simplifiedSizes && simplifiedSizes.length > 0;
  const allowCustomTrimForSimplified =
    isSimplifiedProduct &&
    !hideSimplifiedSizeSelect &&
    schema?.template?.simplified != null &&
    (schema.template.simplified as { allow_custom_trim?: boolean }).allow_custom_trim === true;

  const selectedSizeId = specs.size_id ?? (simplifiedSizes?.length ? simplifiedSizes[0].id : undefined);
  const selectedSize = simplifiedSizes?.find((s: any) => String(s.id) === String(selectedSizeId));
  const quantityAtLeastMin = (current: number | undefined, minQty: number) =>
    typeof current === 'number' && Number.isFinite(current) && current >= minQty ? current : minQty;
  const multipageLike =
    isMultiPageProduct ||
    isMultipageLikeProduct({ simplifiedPages: effectivePagesProp });
  const resolveMinQtyForSize = (size: any) =>
    resolveMultipageMinQty(size, { multipageLike, itemsPerSheet });
  const minQtyForSize = isCustomFormat ? 1 : selectedSize ? resolveMinQtyForSize(selectedSize) : 1;

  const [pagesCustomMode, setPagesCustomMode] = useState(false);

  useEffect(() => {
    setPagesCustomMode(false);
  }, [selectedSizeId, isMultiPageProduct, effectivePagesProp?.options?.join(',')]);

  //  Устанавливаем первый размер и мин. количество для упрощённых продуктов
  React.useEffect(() => {
    if (isSimplifiedProduct && simplifiedSizes.length > 0) {
      const isValidSizeId = specs.size_id != null && simplifiedSizes.some((s: any) => String(s.id) === String(specs.size_id));
      if (!isValidSizeId) {
        const first = simplifiedSizes[0] as any;
        const minQty = resolveMinQtyForSize(first);
        updateSpecs({ 
          size_id: first.id,
          format: `${first.width_mm}×${first.height_mm}`,
          quantity: quantityAtLeastMin(specs.quantity, minQty),
        }, true);
      }
    }
  }, [isSimplifiedProduct, simplifiedSizes, specs.size_id, updateSpecs]);

  return (
    <div className="form-section compact">
      <h3><AppIcon name="settings" size="xs" /> Параметры</h3>
      <div
        className={`params-grid compact${isMultiPageProduct ? ' params-grid--multipage' : ''}`}
      >
        {/*  Размер изделия для упрощённых продуктов (длинные названия — подсказка + обрезка) */}
        {isSimplifiedProduct && !hideSimplifiedSizeSelect && (() => {
          const sizeLabel = (size: { label?: string; width_mm: number; height_mm: number }) => {
            const name = String(size.label || '').trim();
            return name || `${size.width_mm}×${size.height_mm} мм`;
          };
          const shortSizeList =
            simplifiedSizes.length > 0 &&
            simplifiedSizes.length <= 5 &&
            simplifiedSizes.every((size) => sizeLabel(size).length <= 28);
          const chooseCatalogSize = (id: string) => {
            setIsCustomFormat(false);
            const size = simplifiedSizes.find((s: any) => String(s.id) === String(id)) as any;
            const minQty = resolveMinQtyForSize(size);
            updateSpecs({
              size_id: id,
              quantity: quantityAtLeastMin(specs.quantity, minQty),
              format: size ? `${size.width_mm}×${size.height_mm}` : specs.format,
              customFormat: undefined,
            }, true);
          };
          const chooseCustomSize = () => {
            const fallbackWidth = customFormat.width || (selectedSize ? String(selectedSize.width_mm) : '');
            const fallbackHeight = customFormat.height || (selectedSize ? String(selectedSize.height_mm) : '');
            const anchorSizeId = resolveCustomTrimAnchorSizeId(
              simplifiedSizes,
              schema?.template?.simplified as { custom_trim_pricing_size_id?: number | string } | undefined
            );
            setIsCustomFormat(true);
            setCustomFormat(() => ({ width: fallbackWidth, height: fallbackHeight }));
            if (fallbackWidth && fallbackHeight) {
              updateSpecs({
                ...(anchorSizeId != null ? { size_id: anchorSizeId } : {}),
                format: `${fallbackWidth}×${fallbackHeight}`,
                customFormat: { width: fallbackWidth, height: fallbackHeight },
              }, true);
            } else if (anchorSizeId != null) {
              updateSpecs({ size_id: anchorSizeId }, true);
            }
          };
          return (
            <div className={`param-group param-group--size-block${allowCustomTrimForSimplified ? ' param-group--size-choices' : ' param-group--narrow'}`}>
              <label>
                Размер изделия <span style={{ color: 'var(--danger, #c53030)' }}>*</span>
              </label>
              {allowCustomTrimForSimplified && shortSizeList ? (
                <div className="size-choice-list" role="radiogroup" aria-label="Размер изделия">
                  {simplifiedSizes.map((size) => {
                    const active = !isCustomFormat && String(selectedSizeId) === String(size.id);
                    return (
                      <button
                        key={size.id}
                        type="button"
                        role="radio"
                        aria-checked={active}
                        className={active ? 'size-choice-btn is-active' : 'size-choice-btn'}
                        title={`${size.width_mm}×${size.height_mm} мм`}
                        onClick={() => chooseCatalogSize(String(size.id))}
                      >
                        {sizeLabel(size)}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <select
                  value={isCustomFormat ? '' : selectedSizeId}
                  onChange={(e) => {
                    if (!e.target.value) return;
                    chooseCatalogSize(e.target.value);
                  }}
                  className="form-control"
                  required={!isCustomFormat}
                  title={selectedSize ? `${sizeLabel(selectedSize)} (${selectedSize.width_mm}×${selectedSize.height_mm} мм)` : undefined}
                >
                  {isCustomFormat && <option value="">Формат из списка</option>}
                  {simplifiedSizes.map(size => (
                    <option key={size.id} value={size.id}>
                      {sizeLabel(size)} ({size.width_mm}×{size.height_mm} мм)
                    </option>
                  ))}
                </select>
              )}
              {allowCustomTrimForSimplified && (
                <button
                  type="button"
                  className={isCustomFormat ? 'size-choice-btn size-choice-btn--custom is-active' : 'size-choice-btn size-choice-btn--custom'}
                  aria-pressed={isCustomFormat}
                  onClick={chooseCustomSize}
                >
                  Произвольный размер
                </button>
              )}
              {allowCustomTrimForSimplified && isCustomFormat && (
                <div className="custom-format-inputs custom-format-inputs--size">
                  <input
                    type="number"
                    placeholder="Ширина (мм)"
                    value={customFormat.width}
                    onChange={(e) => {
                      const nextWidth = e.target.value;
                      setCustomFormat((prev) => ({ ...prev, width: nextWidth }));
                      const nextHeight = customFormat.height;
                      if (nextWidth && nextHeight) {
                        updateSpecs({
                          format: `${nextWidth}×${nextHeight}`,
                          customFormat: { width: nextWidth, height: nextHeight },
                        }, true);
                      }
                    }}
                    className="form-control"
                    min="1"
                    aria-label="Ширина, мм"
                  />
                  <span>×</span>
                  <input
                    type="number"
                    placeholder="Высота (мм)"
                    value={customFormat.height}
                    onChange={(e) => {
                      const nextHeight = e.target.value;
                      setCustomFormat((prev) => ({ ...prev, height: nextHeight }));
                      const nextWidth = customFormat.width;
                      if (nextWidth && nextHeight) {
                        updateSpecs({
                          format: `${nextWidth}×${nextHeight}`,
                          customFormat: { width: nextWidth, height: nextHeight },
                        }, true);
                      }
                    }}
                    className="form-control"
                    min="1"
                    aria-label="Высота, мм"
                  />
                </div>
              )}
              {validationErrors.format && (
                <div className="text-sm text-red-600">{validationErrors.format}</div>
              )}
            </div>
          );
        })()}

        {/* Формат (скрываем для упрощённых продуктов) */}
        {hasField('format') && !isSimplifiedProduct && (
        <div className="param-group param-group--narrow">
          <label>
            {getLabel('format', 'Формат')}
            {isRequired('format') && <span style={{ color: 'var(--danger, #c53030)' }}>*</span>}
          </label>
          <select
            value={isCustomFormat ? 'custom' : (specs.format || (getEnum('format').length ? getEnum('format')[0] : availableFormats[0] || ''))}
            onChange={(e) => {
              if (e.target.value === 'custom') {
                setIsCustomFormat(true);
              } else {
                setIsCustomFormat(false);
                updateSpecs({ format: e.target.value }, true); //  instant=true для select
              }
            }}
            className="form-control"
            required={isRequired('format')}
          >
            {(getEnum('format').length ? getEnum('format') : availableFormats).map((format: string) => (
              <option key={format} value={format}>{format}</option>
            ))}
            <option value="custom">Произвольный размер</option>
          </select>
          {isCustomFormat && (
            <div className="custom-format-inputs">
              <input
                type="number"
                placeholder="Ширина (мм)"
                value={customFormat.width}
                onChange={(e) => {
                  const newWidth = e.target.value;
                  setCustomFormat(prev => ({ ...prev, width: newWidth }));
                  //  Обновляем specs при изменении кастомного формата
                  if (newWidth && customFormat.height) {
                    updateSpecs({
                      format: `${newWidth}×${customFormat.height}`,
                      customFormat: { width: newWidth, height: customFormat.height }
                    }, true);
                  }
                }}
                className="form-control"
              />
              <span>×</span>
              <input
                type="number"
                placeholder="Высота (мм)"
                value={customFormat.height}
                onChange={(e) => {
                  const newHeight = e.target.value;
                  setCustomFormat(prev => ({ ...prev, height: newHeight }));
                  //  Обновляем specs при изменении кастомного формата
                  if (customFormat.width && newHeight) {
                    updateSpecs({
                      format: `${customFormat.width}×${newHeight}`,
                      customFormat: { width: customFormat.width, height: newHeight }
                    }, true);
                  }
                }}
                className="form-control"
              />
            </div>
          )}
        </div>
        )}

        {/* Количество */}
        <div className="param-group param-group--quantity">
          <label>
            {getLabel('quantity', 'Количество')}
          </label>
          <div className="quantity-controls">
            {(() => {
              const minQty = isSimplifiedProduct ? minQtyForSize : (getMin('quantity') ?? 1);
              const safeQty = Number.isFinite(specs.quantity) ? specs.quantity : 0;
              return (
                <>
            <button 
              type="button"
              className="quantity-btn quantity-btn-minus"
                  onClick={() =>updateSpecs({ quantity: Math.max(minQty, safeQty - 1) }, true)}
            >
              −
            </button>
            <input
              type="number"
                  value={specs.quantity ?? ''}
                  onChange={(e) => {
                    const raw = e.target.value;
                    updateSpecs({ quantity: raw === '' ? undefined : Number(raw) });
                  }}
                  min={minQty}
              placeholder={getPlaceholder('quantity', '')}
              className={`quantity-input ${validationErrors.quantity ? 'error' : ''}`}
              required={isRequired('quantity')}
            />
            <button 
              type="button"
              className="quantity-btn quantity-btn-plus"
                  onClick={() =>updateSpecs({ quantity: Math.max(minQty, safeQty) + 1 }, true)}
            >
              +
            </button>
                </>
              );
            })()}
          </div>
          {validationErrors.quantity && (
            <div className="text-sm text-red-600">{validationErrors.quantity}</div>
          )}
        </div>
        {(isSimplifiedProduct && minQtyForSize > 1) ||
        (isSimplifiedProduct && specs.quantity != null && specs.quantity < minQtyForSize) ||
        (!multipageLike &&
          itemsPerSheet != null &&
          itemsPerSheet > 1 &&
          specs.quantity != null &&
          specs.quantity > 0) ? (
          <div className="params-grid__notes">
            {isSimplifiedProduct && minQtyForSize > 1 && (
              <p className="param-hint">
                Мин. тираж для размера: {minQtyForSize} шт.
                {!multipageLike &&
                itemsPerSheet != null &&
                itemsPerSheet > 1 &&
                (selectedSize as any)?.min_qty == null
                  ? ` (на лист помещается ${itemsPerSheet} шт.)`
                  : (selectedSize as any)?.min_qty != null
                    ? ' (задано в шаблоне)'
                    : ''}
              </p>
            )}
            {isSimplifiedProduct && specs.quantity != null && specs.quantity < minQtyForSize && (
              <div className="text-sm text-warning">
                Рекомендуемое количество для выбранного размера: {minQtyForSize} шт.
              </div>
            )}
            {!multipageLike &&
            itemsPerSheet != null &&
            itemsPerSheet > 1 &&
            specs.quantity != null &&
            specs.quantity > 0 &&
            (() => {
              const q = Number(specs.quantity);
              const currentSheets = Math.ceil(q / itemsPerSheet);
              const nextPriceChangeQty = currentSheets * itemsPerSheet + 1;
              return (
                <div className="text-sm text-muted">
                  Следующее изменение цены: при {nextPriceChangeQty} шт.
                </div>
              );
            })()}
          </div>
        ) : null}

        {showBlockSheets && (
          <div className="param-group param-group--pages">
            <label>Листы блока</label>
            <input
              type="number"
              min={1}
              max={SHEET_BLOCK_MAX_SHEETS}
              className={`form-control${validationErrors.notebook_sheets ? ' error' : ''}`}
              value={specs.notebook_sheets ?? ''}
              onChange={(e) => {
                const sheets = Math.max(1, Math.floor(Number(e.target.value)) || 1)
                updateSpecs({
                  notebook_sheets: sheets,
                  pages: springTotalPages(sheets),
                  sides: 2,
                }, true)
              }}
            />
            <p className="param-hint">
              Лист считается с двух сторон. Обложка — ещё два картона, в листы блока они не входят.
            </p>
            {validationErrors.notebook_sheets && (
              <p className="param-error">{validationErrors.notebook_sheets}</p>
            )}
          </div>
        )}

        {showCoverPrint && (
          <div className="param-group">
            <label>Печать обложки</label>
            <select
              className="form-control"
              value={specs.cover_print ?? 'outside'}
              onChange={(e) => {
                const choice = e.target.value === 'both' ? 'both' : 'outside'
                updateSpecs({
                  cover_print: choice,
                  cover_print_sides_mode: coverPrintChoiceToSides(choice),
                }, true)
              }}
            >
              <option value="outside">Только снаружи</option>
              <option value="both">С двух сторон</option>
            </select>
          </div>
        )}

        {showCoverPrint && (
          <CoverLaminationField
            serviceId={specs.cover_lamination_service_id}
            variantId={specs.cover_lamination_variant_id}
            onChange={(serviceId, variantId) =>
              updateSpecs(
                {
                  cover_lamination_service_id: serviceId,
                  cover_lamination_variant_id: variantId ?? null,
                },
                true,
              )
            }
          />
        )}

        {/* Стороны печати */}
        {hasField('sides') && !showCoverPrint && !hidePages && (
        <div className="param-group">
          <label>
            {getLabel('sides', 'Стороны')}
            {isRequired('sides') && <span style={{ color: 'var(--danger, #c53030)' }}>*</span>}
          </label>
          <select
            value={specs.sides}
            onChange={(e) => updateSpecs({ sides: parseInt(e.target.value) as 1 | 2 }, true)} //  instant
            className="form-control"
            required={isRequired('sides')}
          >
            {(getEnum('sides').length ? getEnum('sides') : [1,2]).map((s: number) => (
              <option key={s} value={s}>{s === 1 ? 'Односторонние' : 'Двусторонние'}</option>
            ))}
          </select>
        </div>
        )}

        {/* Страницы: пресеты из шаблона + произвольное число (если разрешено) */}
        {!hidePages && (() => {
          const fromTemplate = Array.isArray(effectivePagesProp?.options)
            ? effectivePagesProp!.options!.map((n) => Number(n)).filter((n) => Number.isFinite(n))
            : [];
          const fromSchema = (getEnum('pages') as number[]) || [];
          const allowedOptions = fromTemplate.length > 0 ? fromTemplate : fromSchema;
          const showPages =
            isMultiPageProduct ||
            hasField('pages') ||
            allowedOptions.length > 0 ||
            effectivePagesProp?.allowCustom === true;
          if (!showPages) return null;

          const allowCustom = isMultiPageProduct || effectivePagesProp?.allowCustom !== false;
          const { min: minBound, max: maxBound } = resolveCalculatorPagesBounds({
            pagesConfig: effectivePagesProp,
            allowedOptions,
            allowCustom,
            isMultipageLike: multipageLike,
          });
          const stepHint = effectivePagesProp?.step;
          const pagesRaw = specs.pages;
          const hasPagesValue =
            pagesRaw != null && Number.isFinite(Number(pagesRaw)) && Number(pagesRaw) > 0;
          const current = hasPagesValue
            ? Number(pagesRaw)
            : Number(allowedOptions[0] ?? minBound ?? 4);
          const inPresetList = hasPagesValue && allowedOptions.includes(current);
          const showCustomPagesInput =
            allowCustom && (allowedOptions.length === 0 || pagesCustomMode || !inPresetList);
          const selectValue =
            allowedOptions.length > 0
              ? showCustomPagesInput && (pagesCustomMode || !inPresetList)
                ? '__custom__'
                : String(inPresetList ? current : allowedOptions[0])
              : '__custom__';

          if (!isMultiPageProduct && allowedOptions.length === 0 && hasField('pages')) {
            const fe = getEnum('pages') as number[];
            if (fe.length > 0 && !allowCustom) {
              return (
                <div className="param-group">
                  <label>
                    {getLabel('pages', 'Страницы')}
                    {isRequired('pages') && <span style={{ color: 'var(--danger, #c53030)' }}>*</span>}
                  </label>
                  <select
                    value={specs.pages ?? fe[0]}
                    onChange={(e) => updateSpecs({ pages: parseInt(e.target.value, 10) })}
                    className="form-control"
                    required={isRequired('pages')}
                  >
                    {fe.map((p: number) => (
                      <option key={p} value={p}>
                        {p} стр.
                      </option>
                    ))}
                  </select>
                </div>
              );
            }
          }

          if (allowedOptions.length === 0 && !allowCustom && !isMultiPageProduct) {
            return null;
          }

          const pagesBoundsHint =
            minBound != null && maxBound != null
              ? `от ${minBound} до ${maxBound} стр.${stepHint != null ? `, кратно ${stepHint}` : ''}`
              : stepHint != null
                ? `кратно ${stepHint}`
                : null;

          return (
            <div className="param-group param-group--pages">
              <label>
                {getLabel('pages', 'Страницы')}
                {isRequired('pages') && <span className="param-required-mark">*</span>}
              </label>
              {allowedOptions.length > 0 && (
                <select
                  value={selectValue}
                  onChange={(e) => {
                    const v = e.target.value;
                    if (v === '__custom__') {
                      setPagesCustomMode(true);
                      const keepPages = Number.isFinite(current) && current > 0 ? current : allowedOptions[0] ?? minBound ?? 4;
                      updateSpecs({ pages: keepPages }, true);
                      return;
                    }
                    setPagesCustomMode(false);
                    updateSpecs({ pages: parseInt(v, 10) }, true);
                  }}
                  className={`form-control${validationErrors.pages ? ' error' : ''}`}
                  required={isRequired('pages') && !allowCustom}
                >
                  {allowedOptions.map((p: number) => (
                    <option key={p} value={p}>
                      {p} стр.
                    </option>
                  ))}
                  {allowCustom && (
                    <option value="__custom__">Другое количество…</option>
                  )}
                </select>
              )}
              {showCustomPagesInput && (
                <CustomPagesField
                  specsPages={
                    hasPagesValue ? current : undefined
                  }
                  validationErrors={validationErrors}
                  minBound={minBound}
                  maxBound={maxBound}
                  stepHint={stepHint}
                  allowedOptions={allowedOptions}
                  sublabel={allowedOptions.length > 0 ? 'Своё число страниц' : 'Число страниц'}
                  updateSpecs={updateSpecs}
                  resetKey={`${selectedSizeId}|${pagesCustomMode}|${allowedOptions.join(',')}`}
                />
              )}
              {pagesBoundsHint && (
                <p className="param-hint param-hint--bounds">{pagesBoundsHint}</p>
              )}
              {validationErrors.pages && (
                <p className="param-error">{validationErrors.pages}</p>
              )}
            </div>
          );
        })()}

        {bindingServiceId != null && bindingVariants.length > 0 && (
          <BindingVariantSelector
            variants={bindingVariants}
            value={bindingVariantId}
            disabled={bindingVariantLocked}
            onChange={(variantId) => onBindingVariantChange?.(variantId)}
            pagesHint={bindingPagesHint}
            error={validationErrors.binding}
          />
        )}

        {/* Магнитные (для визиток) */}
        {hasField('magnetic') && (
        <div className="param-group checkbox-group">
          <label>
            <input
              type="checkbox"
              checked={(specs as any).magnetic || false}
              onChange={(e) => updateSpecs({ magnetic: e.target.checked })}
            />
            {getLabel('magnetic', 'Магнитные')}
          </label>
        </div>
        )}
      </div>
    </div>
  );
};

export default ParamsSection;


