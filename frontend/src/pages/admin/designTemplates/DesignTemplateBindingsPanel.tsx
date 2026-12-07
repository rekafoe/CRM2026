import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Button } from '../../../components/common';
import { AppIcon } from '../../../components/ui/AppIcon';
import {
  addSubtypeDesign,
  getDesignTemplates,
  getSubtypeDesigns,
  removeSubtypeDesign,
  type DesignTemplate,
  type SubtypeDesignLink,
} from '../../../api';
import { getProductTemplateConfig } from '../../../services/products';
import { useProductDirectoryStore } from '../../../stores/productDirectoryStore';
import {
  getEffectiveConfig,
  type ProductTypeVariant,
  type SimplifiedConfig,
  type SimplifiedSizeConfig,
} from '../../../features/productTemplate/hooks/useProductTemplate';
import {
  pageCountAllowedForSubtype,
  parseDesignTemplateDimensions,
  sizeMatchesTrimFormat,
} from '../../../features/productTemplate/utils/designTemplateSpec';
import { resolveTemplatePreviewUrl } from './designTemplateCatalogUtils';
import { canEditDesign, isDesignCatalogAdmin, readStoredCatalogUser } from './designTemplateAccess';
import { useCurrentUser } from '../../../hooks/useCurrentUser';
import { API_BASE_URL } from '../../../config/constants';
import '../../../features/productTemplate/components/SimplifiedTemplateSection.css';
import './DesignTemplateBindingsPanel.css';

type BindingsPanelProps = {
  initialProductId?: number;
  initialTypeId?: number;
  highlightTemplateId?: number;
};

type TypeSizeTarget = {
  key: string;
  typeId: number;
  typeName: string;
  size: SimplifiedSizeConfig;
  pagesConfig?: ReturnType<typeof getEffectiveConfig>['pages'];
};

const LEGACY_SIZE_KEY = '';
const targetKey = (typeId: number, sizeId: string) => `${typeId}:${sizeId}`;

function targetsWithSameTrim(targets: TypeSizeTarget[], reference: TypeSizeTarget): TypeSizeTarget[] {
  return targets.filter((target) =>
    sizeMatchesTrimFormat(reference.size.width_mm, reference.size.height_mm, [target.size]),
  );
}

function parseSimplifiedFromConfig(configData: Record<string, unknown> | undefined): SimplifiedConfig | null {
  if (!configData?.simplified || typeof configData.simplified !== 'object') return null;
  return configData.simplified as SimplifiedConfig;
}

export const DesignTemplateBindingsPanel: React.FC<BindingsPanelProps> = ({
  initialProductId,
  initialTypeId,
  highlightTemplateId,
}) => {
  const navigate = useNavigate();
  const currentUser = useCurrentUser();
  const catalogUser = currentUser ?? readStoredCatalogUser();
  const userIsAdmin = isDesignCatalogAdmin(catalogUser?.role);
  const [searchParams, setSearchParams] = useSearchParams();
  const products = useProductDirectoryStore((s) => s.products);
  const initializeDirectory = useProductDirectoryStore((s) => s.initialize);

  const [productId, setProductId] = useState<number | ''>(initialProductId ?? '');
  const [selectedTypeIds, setSelectedTypeIds] = useState<number[]>(initialTypeId ? [initialTypeId] : []);
  const [simplified, setSimplified] = useState<SimplifiedConfig | null>(null);
  const [configLoading, setConfigLoading] = useState(false);
  const [configError, setConfigError] = useState<string | null>(null);

  const [links, setLinks] = useState<SubtypeDesignLink[]>([]);
  const [linksLoading, setLinksLoading] = useState(false);

  const [modalOpen, setModalOpen] = useState(false);
  const [modalTargetKey, setModalTargetKey] = useState<string | null>(null);
  const [allTemplates, setAllTemplates] = useState<DesignTemplate[]>([]);
  const [loadingTemplates, setLoadingTemplates] = useState(false);
  const [adding, setAdding] = useState<number | null>(null);
  const [modalSearch, setModalSearch] = useState('');
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const syncUrl = useCallback((pid: number | '', typeIds: number[]) => {
    const next = new URLSearchParams(searchParams);
    next.set('tab', 'bindings');
    if (pid !== '') next.set('productId', String(pid));
    else next.delete('productId');
    if (typeIds.length > 0) next.set('typeId', String(typeIds[0]));
    else next.delete('typeId');
    setSearchParams(next, { replace: true });
  }, [searchParams, setSearchParams]);

  useEffect(() => {
    void initializeDirectory();
  }, [initializeDirectory]);

  useEffect(() => {
    if (initialProductId != null) setProductId(initialProductId);
  }, [initialProductId]);

  useEffect(() => {
    if (initialTypeId != null) setSelectedTypeIds([initialTypeId]);
  }, [initialTypeId]);

  const loadConfig = useCallback(async (pid: number) => {
    setConfigLoading(true);
    setConfigError(null);
    try {
      const cfg = await getProductTemplateConfig(pid);
      const parsed = parseSimplifiedFromConfig(cfg?.config_data as Record<string, unknown> | undefined);
      if (!parsed) {
        setSimplified(null);
        setConfigError('У продукта нет настроенных размеров (simplified). Откройте карточку продукта.');
      } else {
        setSimplified(parsed);
      }
    } catch {
      setConfigError('Не удалось загрузить продукт.');
      setSimplified(null);
    } finally {
      setConfigLoading(false);
    }
  }, []);

  useEffect(() => {
    if (typeof productId !== 'number') {
      setSimplified(null);
      return;
    }
    void loadConfig(productId);
  }, [productId, loadConfig]);

  const types: ProductTypeVariant[] = useMemo(
    () => simplified?.types ?? [],
    [simplified],
  );

  useEffect(() => {
    if (types.length === 0) return;
    setSelectedTypeIds((current) => {
      const valid = current.filter((id) => types.some((type) => Number(type.id) === Number(id)));
      if (valid.length > 0) return valid;
      const def = types.find((type) => type.default) ?? types[0];
      return [def.id];
    });
  }, [types]);

  const typeSizeTargets = useMemo<TypeSizeTarget[]>(() => {
    if (!simplified) return [];
    return selectedTypeIds.flatMap((typeId) => {
      const type = types.find((item) => Number(item.id) === Number(typeId));
      const config = getEffectiveConfig(simplified, simplified.types?.length ? typeId : null);
      return (config?.sizes ?? []).map((size) => ({
        key: targetKey(typeId, String(size.id)),
        typeId,
        typeName: type?.name || `Подтип ${typeId}`,
        size,
        pagesConfig: config?.pages,
      }));
    });
  }, [simplified, selectedTypeIds, types]);

  const loadLinks = useCallback(async () => {
    if (typeof productId !== 'number' || selectedTypeIds.length === 0) {
      setLinks([]);
      return;
    }
    setLinksLoading(true);
    try {
      const responses = await Promise.all(
        selectedTypeIds.map((typeId) => getSubtypeDesigns(productId, Number(typeId))),
      );
      setLinks(responses.flatMap((response) => response.data));
    } catch {
      setLinks([]);
    } finally {
      setLinksLoading(false);
    }
  }, [productId, selectedTypeIds]);

  useEffect(() => {
    void loadLinks();
  }, [loadLinks]);

  const linksBySize = useMemo(() => {
    const map = new Map<string, SubtypeDesignLink[]>();
    for (const link of links) {
      const key = targetKey(Number(link.type_id), link.size_id?.trim() || LEGACY_SIZE_KEY);
      const list = map.get(key) ?? [];
      list.push(link);
      map.set(key, list);
    }
    return map;
  }, [links]);

  const sizesMissingDesigns = useMemo(
    () => typeSizeTargets.filter((target) => !(linksBySize.get(target.key)?.length)),
    [typeSizeTargets, linksBySize],
  );

  const setProduct = (value: string) => {
    const pid = value ? Number(value) : '';
    setProductId(pid);
    setSelectedTypeIds([]);
    setActionNotice(null);
    syncUrl(pid, []);
  };

  const updateTypeSelection = (ids: number[]) => {
    setSelectedTypeIds(ids);
    setActionNotice(null);
    if (typeof productId === 'number') syncUrl(productId, ids);
  };

  const toggleType = (typeId: number, checked: boolean) => {
    const next = new Set(selectedTypeIds);
    if (checked) next.add(typeId);
    else next.delete(typeId);
    updateTypeSelection(Array.from(next));
  };

  const removeType = (typeId: number) => {
    updateTypeSelection(selectedTypeIds.filter((id) => id !== typeId));
  };

  const openModalForSize = useCallback(async (key: string) => {
    setModalTargetKey(key);
    setModalSearch(highlightTemplateId ? String(highlightTemplateId) : '');
    setModalOpen(true);
    if (allTemplates.length > 0) return;
    setLoadingTemplates(true);
    try {
      const res = await getDesignTemplates();
      setAllTemplates(res.data.filter((t) => t.is_active === 1 && canEditDesign(catalogUser, t)));
    } catch {
      setAllTemplates([]);
    } finally {
      setLoadingTemplates(false);
    }
  }, [catalogUser, highlightTemplateId, allTemplates.length]);

  const handleAdd = useCallback(
    async (templateId: number, sizeId: string) => {
      if (typeof productId !== 'number') return;
      const reference = typeSizeTargets.find((target) => String(target.size.id) === sizeId);
      const targets = reference ? targetsWithSameTrim(typeSizeTargets, reference) : [];
      if (targets.length === 0) return;
      const template = allTemplates.find((item) => item.id === templateId);
      if (template) {
        const dim = parseDesignTemplateDimensions(template);
        for (const target of targets) {
          if (dim && !sizeMatchesTrimFormat(dim.width_mm, dim.height_mm, [target.size])) {
            if (!window.confirm(`Размер макета не совпадает с форматом «${target.size.label}» (${target.typeName}). Прикрепить всё равно?`)) return;
          }
          if (dim && target.pagesConfig?.options?.length && !pageCountAllowedForSubtype(dim.page_count, target.pagesConfig)) {
            if (!window.confirm(`Число страниц в шаблоне не совпадает с подтипом «${target.typeName}». Прикрепить всё равно?`)) return;
          }
        }
      }

      setAdding(templateId);
      let added = 0;
      let alreadyLinked = 0;
      const errors: string[] = [];
      try {
        for (const target of targets) {
          try {
            await addSubtypeDesign(productId, Number(target.typeId), templateId, String(target.size.id));
            added += 1;
          } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            if (message.includes('409')) alreadyLinked += 1;
            else errors.push(`${target.typeName}: ${message}`);
          }
        }
        await loadLinks();
        setModalOpen(false);
        const withoutSize = selectedTypeIds.length - targets.length;
        const notice = [`Добавлено: ${added}`];
        if (alreadyLinked > 0) notice.push(`уже было: ${alreadyLinked}`);
        if (withoutSize > 0) notice.push(`без такого размера: ${withoutSize}`);
        if (errors.length > 0) notice.push(`ошибки: ${errors.length}`);
        setActionNotice(notice.join(' · '));
        if (errors.length > 0) alert(errors.join('\n'));
      } finally {
        setAdding(null);
      }
    },
    [productId, selectedTypeIds, typeSizeTargets, loadLinks, allTemplates],
  );

  const handleRemove = useCallback(
    async (linkId: number) => {
      if (typeof productId !== 'number') return;
      if (!confirm('Убрать макет с этого размера?')) return;
      try {
        await removeSubtypeDesign(productId, linkId);
        setLinks((prev) => prev.filter((l) => l.id !== linkId));
      } catch {
        alert('Ошибка');
      }
    },
    [productId],
  );

  const modalTarget = modalTargetKey
    ? typeSizeTargets.find((target) => target.key === modalTargetKey) ?? null
    : null;
  const modalTargets = modalTarget ? targetsWithSameTrim(typeSizeTargets, modalTarget) : [];

  const modalTemplates = useMemo(() => {
    const q = modalSearch.trim().toLowerCase();
    if (!q) return allTemplates;
    return allTemplates.filter((t) => `${t.id} ${t.name}`.toLowerCase().includes(q));
  }, [allTemplates, modalSearch]);

  const ready = typeof productId === 'number' && !configLoading && !configError && typeSizeTargets.length > 0;

  return (
    <div className="subtype-designs-card">
      <p className="design-bindings-hint">
        К каждому размеру подтипа — хотя бы один активный шаблон. То же самое, что вкладка «Дизайн» в карточке продукта.
      </p>

      <div className="design-bindings-filters">
        <label className="design-bindings-filter design-bindings-filter--product">
          <span className="design-bindings-filter__label">Продукт</span>
          <select value={productId === '' ? '' : String(productId)} onChange={(e) => setProduct(e.target.value)}>
            <option value="">— выберите продукт —</option>
            {products.map((p) => (
              <option key={p.id} value={p.id}>{p.name}</option>
            ))}
          </select>
        </label>
        {types.length > 0 && productId !== '' && (
          <details className="design-bindings-type-picker">
            <summary>
              <span className="design-bindings-filter__label">Подтипы</span>
              <span className="design-bindings-type-picker__value">
                <strong>{selectedTypeIds.length} из {types.length}</strong>
                <AppIcon name="arrow-down" size="xs" />
              </span>
            </summary>
            <div className="design-bindings-type-picker__menu">
              {types.map((type) => (
                <label key={type.id} className="design-bindings-type-option">
                  <input
                    type="checkbox"
                    checked={selectedTypeIds.includes(Number(type.id))}
                    onChange={(e) => toggleType(Number(type.id), e.target.checked)}
                  />
                  <span>{type.name}</span>
                </label>
              ))}
            </div>
          </details>
        )}
        {productId !== '' && (
          <Button
            variant="secondary"
            className="design-bindings-product-link"
            onClick={() => navigate(`/adminpanel/products/${productId}`)}
          >
            Карточка продукта
          </Button>
        )}
      </div>
      {types.length > 1 && productId !== '' && (
        <>
          <p className="subtype-designs-card__hint">
            Выберите один или несколько подтипов: шаблон прикрепится сразу ко всем, у которых есть выбранный размер.
          </p>
          <div className="design-bindings-selected" aria-label="Выбранные подтипы">
            {types.filter((type) => selectedTypeIds.includes(Number(type.id))).map((type) => (
              <span key={type.id} className="design-bindings-selected__chip">
                {type.name}
                <button
                  type="button"
                  title={`Убрать «${type.name}»`}
                  aria-label={`Убрать «${type.name}»`}
                  onClick={() => removeType(Number(type.id))}
                >
                  <AppIcon name="x" size="xs" />
                </button>
              </span>
            ))}
          </div>
        </>
      )}

      {configLoading && <p className="subtype-designs-card__hint">Загрузка…</p>}
      {configError && <p className="design-bindings-error">{configError}</p>}

      {productId === '' && !configLoading && (
        <p className="design-bindings-empty">Выберите продукт.</p>
      )}

      {typeof productId === 'number' && !configLoading && !configError && typeSizeTargets.length === 0 && (
        <p className="design-bindings-empty">
          Нет размеров — добавьте в{' '}
          <button type="button" className="subtype-designs-card__matrix-link" onClick={() =>navigate(`/adminpanel/products/${productId}`)}>
            карточке продукта
          </button>
          .
        </p>
      )}

      {ready && (
        <p className="design-bindings-status">
          Подтипов: <strong>{selectedTypeIds.length}</strong> · размеров: <strong>{typeSizeTargets.length}</strong>
          {sizesMissingDesigns.length > 0 && (
            <> · без макета: <strong>{sizesMissingDesigns.length}</strong></>
          )}
        </p>
      )}
      {actionNotice && <p className="design-bindings-status" role="status">{actionNotice}</p>}

      {sizesMissingDesigns.length > 0 && ready && (
        <div className="subtype-designs-coverage-alert" role="alert">
          <strong>Нет дизайнов:</strong>{' '}
          {sizesMissingDesigns.map((target) => `${target.typeName} / ${target.size.label || target.size.id}`).join(', ')}
        </div>
      )}

      {linksLoading && ready && <p className="subtype-designs-card__hint">Загрузка привязок…</p>}

      {ready && !linksLoading && (
        <div className="subtype-designs-by-size">
          {typeSizeTargets.map((target) => {
            const sizeLinks = linksBySize.get(target.key) ?? [];
            const missing = sizeLinks.length === 0;
            return (
              <section
                key={target.key}
                className={`subtype-designs-size-block${missing ? ' subtype-designs-size-block--missing' : ''}`}
              >
                <div className="subtype-designs-size-block__header">
                  <div>
                    <h5>{target.typeName} · {target.size.label || target.size.id}</h5>
                    <span className="subtype-designs-size-block__meta">
                      {target.size.width_mm}×{target.size.height_mm} мм · <code>{String(target.size.id)}</code>
                    </span>
                  </div>
                  <Button variant="secondary" onClick={() => void openModalForSize(target.key)}>
                    <AppIcon name="plus" size="xs" /> Добавить
                  </Button>
                </div>
                {missing ? (
                  <p className="subtype-designs-card__hint">Нет макетов для этого размера.</p>
                ) : (
                  <div className="subtype-designs-grid">
                    {sizeLinks.map((link) => (
                      <div
                        key={link.id}
                        className={`subtype-designs-item${
                          highlightTemplateId === link.design_template_id ? ' subtype-designs-item--highlight' : ''
                        }`}
                      >
                        <div className="subtype-designs-item__preview">
                          {link.preview_url ? (
                            <img
                              src={resolveTemplatePreviewUrl(link.preview_url, API_BASE_URL) ?? ''}
                              alt={link.name}
                              className="subtype-designs-item__img"
                            />
                          ) : (
                            <div className="subtype-designs-item__no-preview">
                              <AppIcon name="image" size="sm" />
                            </div>
                          )}
                        </div>
                        <div className="subtype-designs-item__name">{link.name}</div>
                        {canEditDesign(catalogUser, link) && (
                          <button
                            type="button"
                            className="subtype-designs-item__remove"
                            onClick={() =>void handleRemove(link.id)}
                            title="Отвязать"
                          >
                            <AppIcon name="x" size="xs" />
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                )}
              </section>
            );
          })}
        </div>
      )}

      {modalOpen && modalTarget && (
        <div className="subtype-designs-modal-overlay" onClick={() =>setModalOpen(false)}>
          <div className="subtype-designs-modal" onClick={(e) =>e.stopPropagation()} role="dialog" aria-modal="true">
            <div className="subtype-designs-modal__header">
              <h3 className="subtype-designs-modal__title">
                {modalTarget.typeName} · {modalTarget.size.label || modalTarget.size.id}
              </h3>
              <button type="button" className="subtype-designs-modal__close" onClick={() =>setModalOpen(false)}>
                <AppIcon name="x" size="sm" />
              </button>
            </div>
            {selectedTypeIds.length > 1 && (
              <p className="subtype-designs-modal__hint">
                Шаблон будет прикреплён ко всем выбранным подтипам с размером «{modalTarget.size.label || modalTarget.size.id}».
              </p>
            )}
            <input
              type="search"
              className="design-bindings-modal-search"
              placeholder="Поиск шаблона…"
              value={modalSearch}
              onChange={(e) => setModalSearch(e.target.value)}
            />
            {loadingTemplates ? (
              <p className="subtype-designs-modal__hint">Загрузка…</p>
            ) : modalTemplates.length === 0 ? (
              <p className="subtype-designs-modal__hint">
                {userIsAdmin ? 'Нет шаблонов.' : 'Нет ваших активных дизайнов. Сначала добавьте дизайн в каталоге.'}
              </p>
            ) : (
              <div className="subtype-designs-modal-grid">
                {modalTemplates.map((t) => {
                  const alreadyLinked = modalTargets.length > 0 && modalTargets.every((target) =>
                    (linksBySize.get(target.key) ?? []).some((link) => link.design_template_id === t.id),
                  );
                  return (
                    <div key={t.id} className={`subtype-designs-modal-item${alreadyLinked ? ' is-linked' : ''}`}>
                      <div className="subtype-designs-modal-item__preview">
                        {t.preview_url ? (
                          <img src={resolveTemplatePreviewUrl(t.preview_url, API_BASE_URL) ?? ''} alt={t.name} className="subtype-designs-item__img" />
                        ) : (
                          <div className="subtype-designs-item__no-preview">
                            <AppIcon name="image" size="sm" />
                          </div>
                        )}
                      </div>
                      <div className="subtype-designs-modal-item__name">{t.name}</div>
                      <Button
                        variant={alreadyLinked ? 'secondary' : 'primary'}
                        onClick={() => !alreadyLinked && void handleAdd(t.id, String(modalTarget.size.id))}
                        disabled={alreadyLinked || adding === t.id}
                      >
                        {alreadyLinked ? 'Привязан' : adding === t.id ? '…' : 'Прикрепить'}
                      </Button>
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
};
