import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AppIcon } from '../../../components/ui/AppIcon';
import { addSubtypeDesign, updateDesignTemplate, type DesignTemplate } from '../../../api';
import {
  DesignTemplateMultiProductBindField,
  type MultiProductBindValue,
} from './DesignTemplateMultiProductBindField';
import {
  formatTemplateSize,
  getTemplateCatalogStatus,
  parseTemplateSpec,
  type DesignTemplateFamily,
} from './designTemplateCatalogUtils';
import { openSiteSandboxForDesignTemplate } from '../../../features/designTemplates/openSiteSandboxForDesignTemplate';
import { useLocation, useNavigate } from 'react-router-dom';
import { useCurrentUser } from '../../../hooks/useCurrentUser';
import { canEditDesign, designsCatalogPath, isDesignCatalogAdmin, readStoredCatalogUser } from './designTemplateAccess';
import './DesignTemplateFamilyVariantRows.css';

function mergeProductBindIntoSpec(
  template: DesignTemplate,
  bind: { productId: number; typeId: number; sizeId: string },
): Record<string, unknown> {
  let base: Record<string, unknown> = {};
  try {
    if (template.spec) {
      base = typeof template.spec === 'string'
        ? (JSON.parse(template.spec) as Record<string, unknown>)
        : { ...(template.spec as object) };
    }
  } catch {
    base = {};
  }
  return {
    ...base,
    productId: bind.productId,
    typeId: bind.typeId,
    sizeId: bind.sizeId,
  };
}

const STATUS_LABELS = {
  active: 'Активен',
  inactive: 'Неактивен',
  draft: 'Draft',
} as const;

type Props = {
  family: DesignTemplateFamily;
  formatBinding: (parsed: ReturnType<typeof parseTemplateSpec>) => string | null;
  onBound: () => Promise<void>;
  onDelete: (id: number, label?: string) => void | Promise<void>;
};

function bindValueFromTemplate(t: DesignTemplate): MultiProductBindValue {
  const p = parseTemplateSpec(t);
  const typeId = p.typeId != null ? String(p.typeId) : '';
  const sizeId = p.sizeId != null ? String(p.sizeId) : '';
  return {
    productId: p.productId != null ? String(p.productId) : '',
    typeIds: typeId ? [typeId] : [],
    sizeId,
    sizeIdsByType: typeId && sizeId ? { [typeId]: sizeId } : {},
  };
}

function VariantRow({
  variant,
  formatBinding,
  onBound,
  onDelete,
}: {
  variant: DesignTemplate;
  formatBinding: Props['formatBinding'];
  onBound: Props['onBound'];
  onDelete: Props['onDelete'];
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const currentUser = useCurrentUser();
  const catalogUser = currentUser ?? readStoredCatalogUser();
  const canEdit = canEditDesign(catalogUser, variant);
  const userIsAdmin = isDesignCatalogAdmin(catalogUser?.role);
  const deletePending = variant.delete_request_id != null;
  const parsed = useMemo(() => parseTemplateSpec(variant), [variant]);
  const sizeStr = formatTemplateSize(parsed) ?? 'без размера в SVG';
  const status = getTemplateCatalogStatus(variant);
  const bindingLabel = formatBinding(parsed);
  const linked = (variant.subtype_link_count ?? 0) > 0 || Boolean(parsed.productId && parsed.sizeId);

  const [bind, setBind] = useState<MultiProductBindValue>(() => bindValueFromTemplate(variant));
  const [saving, setSaving] = useState(false);
  const [rowError, setRowError] = useState<string | null>(null);
  const [rowOk, setRowOk] = useState<string | null>(null);
  const [sandboxBusy, setSandboxBusy] = useState(false);

  const openMasterEditor = useCallback(() => {
    navigate(`/adminpanel/design-editor/${variant.id}`, {
      state: { catalogPath: designsCatalogPath(location.pathname) },
    });
  }, [location.pathname, navigate, variant.id]);

  const openClientSandbox = useCallback(async () => {
    try {
      setSandboxBusy(true);
      setRowError(null);
      await openSiteSandboxForDesignTemplate(variant);
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Не удалось открыть сайтовый редактор');
    } finally {
      setSandboxBusy(false);
    }
  }, [variant]);

  // Sync when template data reloads from parent
  const specKey = `${parsed.productId ?? ''}:${parsed.typeId ?? ''}:${parsed.sizeId ?? ''}:${variant.subtype_link_count ?? 0}`;
  useEffect(() => {
    setBind(bindValueFromTemplate(variant));
    setRowError(null);
    setRowOk(null);
  }, [variant.id, specKey, variant]);

  const canBind =
    Boolean(bind.productId.trim())
    && bind.typeIds.length > 0
    && Boolean(bind.sizeId.trim());

  const handleBind = useCallback(async () => {
    const productId = Number(bind.productId);
    if (!Number.isFinite(productId) || bind.typeIds.length === 0 || !bind.sizeId.trim()) {
      setRowError('Укажите продукт, подтипы и размер калькулятора');
      return;
    }

    setSaving(true);
    setRowError(null);
    setRowOk(null);
    let added = 0;
    let alreadyLinked = 0;
    let withoutSize = 0;
    const errors: string[] = [];

    try {
      for (const typeId of bind.typeIds) {
        const sizeId = bind.sizeIdsByType[typeId];
        if (!sizeId) {
          withoutSize += 1;
          continue;
        }
        try {
          await addSubtypeDesign(productId, Number(typeId), variant.id, sizeId);
          added += 1;
        } catch (err: unknown) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.includes('UNIQUE') || message.includes('уже') || message.includes('409')) {
            alreadyLinked += 1;
          } else {
            errors.push(`Подтип ${typeId}: ${message.replace(/^\d{3}:\s*/, '')}`);
          }
        }
      }

      await updateDesignTemplate(variant.id, {
        spec: mergeProductBindIntoSpec(variant, {
          productId,
          typeId: Number(bind.typeIds[0]),
          sizeId: bind.sizeId,
        }),
      });

      const notice = [`Добавлено: ${added}`];
      if (alreadyLinked > 0) notice.push(`уже было: ${alreadyLinked}`);
      if (withoutSize > 0) notice.push(`без размера: ${withoutSize}`);
      if (errors.length > 0) notice.push(`ошибки: ${errors.length}`);
      setRowOk(notice.join(' · '));
      if (errors.length > 0) setRowError(errors.join('\n'));
      await onBound();
    } catch (err) {
      setRowError(err instanceof Error ? err.message : 'Не удалось привязать');
    } finally {
      setSaving(false);
    }
  }, [bind, variant, onBound]);

  return (
    <li className={`design-family-variant-row ${linked ? 'design-family-variant-row--linked' : 'design-family-variant-row--unlinked'}`}>
      <div className="design-family-variant-row__maket">
        <div className="design-family-variant-row__maket-main">
          <span className="design-family-variant-row__size-label">Размер макета</span>
          <strong className="design-family-variant-row__size">{sizeStr}</strong>
          <span className="design-family-variant-row__id">#{variant.id}</span>
          <span className={`design-family-variant-row__status design-family-variant-row__status--${status}`}>
            {STATUS_LABELS[status]}
          </span>
          {deletePending && (
            <span className="design-template-pending-badge" title={variant.delete_requested_by_name || undefined}>
              Ожидает удаления
            </span>
          )}
        </div>
        <div className="design-family-variant-row__maket-actions">
          {canEdit && (
            <button
              type="button"
              className="lg-btn lg-btn--sm lg-btn--primary"
              onClick={openMasterEditor}
              title="Master-редактор CRM: абсолютная правка шаблона (текст, фотополя, надписи)"
            >
              <AppIcon name="edit" size="xs" /> Макет
            </button>
          )}
          <button
            type="button"
            className="lg-btn lg-btn--sm"
            onClick={() =>void openClientSandbox()}
            disabled={sandboxBusy}
            title={
              parsed.editorKind === 'souvenir_3d'
                ? 'Клиентский редактор на сайте (3D / souvenir)'
                : 'Клиентский редактор на сайте (printcore.by)'
            }
          >
            <AppIcon name="image" size="xs" /> {sandboxBusy ? '…' : 'На сайте'}
          </button>
          {canEdit && (deletePending && !userIsAdmin ? (
            <span className="design-template-pending-badge">Запрос отправлен</span>
          ) : (
            <button
              type="button"
              className="lg-btn lg-btn--sm lg-btn--icon lg-btn--danger"
              onClick={() =>void onDelete(variant.id, sizeStr)}
              title={userIsAdmin ? 'Удалить этот размер' : 'Запросить удаление этого размера'}
              aria-label={userIsAdmin ? 'Удалить' : 'Запросить удаление'}
            >
              <AppIcon name="trash" size="xs" />
            </button>
          ))}
        </div>
      </div>

      <div className="design-family-variant-row__bind">
        <div className="design-family-variant-row__bind-head">
          <span className="design-family-variant-row__bind-label">Привязка к калькулятору</span>
          {linked && bindingLabel ? (
            <span className="design-family-variant-row__bind-current" title="Текущая привязка">
              <AppIcon name="link" size="xs" /> {bindingLabel}
            </span>
          ) : (
            <span className="design-family-variant-row__bind-warn">не привязан</span>
          )}
        </div>
        {canEdit ? (
          <div className="design-family-variant-row__bind-controls">
            <DesignTemplateMultiProductBindField
              value={bind}
              onChange={setBind}
            />
            <button
              type="button"
              className="lg-btn lg-btn--primary lg-btn--sm design-family-variant-row__bind-btn"
              disabled={!canBind || saving}
              onClick={() =>void handleBind()}
            >
              {saving ? '…' : linked ? 'Обновить привязку' : 'Привязать'}
            </button>
          </div>
        ) : (
          <p className="design-family-variant-row__readonly">Чужой дизайн: привязку меняет тот, кто его загрузил, или администратор.</p>
        )}
        {rowError && <p className="design-family-variant-row__error">{rowError}</p>}
        {rowOk && !rowError && <p className="design-family-variant-row__ok">{rowOk}</p>}
      </div>
    </li>
  );
}

export const DesignTemplateFamilyVariantRows: React.FC<Props> = ({
  family,
  formatBinding,
  onBound,
  onDelete,
}) => (
  <ul className="design-family-variant-rows">
    {family.variants.map((variant) => (
      <VariantRow
        key={variant.id}
        variant={variant}
        formatBinding={formatBinding}
        onBound={onBound}
        onDelete={onDelete}
      />
    ))}
  </ul>
);
