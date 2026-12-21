/**
 * Рефакторенная версия ServicesManagement
 * Использует модульную структуру с хуками и компонентами
 */

import React, { useState, useEffect, useMemo, useCallback, useRef, useId } from 'react';
import { Button, Alert, Modal } from '../../common';
import { AppIcon } from '../../ui/AppIcon';
import { PricingService } from '../../../types/pricing';
import { ServiceFormState } from './components/ServiceForm';
import usePricingServices from '../../../hooks/pricing/usePricingServices';
import { addRangeBoundary, createServiceCategory, createServiceVariant, getPricingServicesBundle, getServiceCategories } from '../../../services/pricing';
import { ServiceCategory } from '../../../types/pricing';
import { getMaterials } from '../../../api';
import { ServiceCategoriesBlock } from './components/ServiceCategoriesBlock';
import { useServicesManagementState } from '../hooks/useServicesManagementState';
import { useServiceOperations } from './hooks/useServiceOperations';
import { useTierOperations } from './hooks/useTierOperations';
import { filterAndSortServices } from './utils/serviceFilters';
import { getServiceIcon, getServiceTypeLabel, getUnitLabel } from './utils/serviceFormatters';
import { bindingQuantityRangeInvalid } from './utils/bindingCopy';
import {
  findWideFormatCategory,
  isBindingService,
  isWideFormatService,
  WIDE_FORMAT_CATEGORY_NAME,
} from './utils/wideFormatServices';
import ServiceForm from './components/ServiceForm';
import ServicesTable from './components/ServicesTable';
import ServiceVolumeTiersPanel from './components/ServiceVolumeTiersPanel';
import { AutoCuttingPriceSidebar } from './components/AutoCuttingPriceSidebar';
import { ServiceVariantsTable } from './components/ServiceVariantsTable';
import { ServicesFilters } from './components/ServicesFilters';
import { ServiceCategoryTableSection } from './components/ServiceCategoryTableSection';
import './ServicesManagement.css';

type ServicesWorkspaceTab = 'ordinary' | 'bindings' | 'wideformat';
type CreateMode = 'service' | 'binding' | 'wideformat';

/** Ключи секций списка услуг (аккордеон по категориям) */
const SVC_SECTION_BINDINGS = 'svc-bindings';
const SVC_SECTION_WIDEFORMAT = 'svc-wideformat';
const svcSectionKey = (categoryId: number | null) =>
  categoryId != null ? `svc-cat-${categoryId}` : 'svc-cat-none';

const emptyServiceForm: ServiceFormState = {
  name: '',
  type: 'postprint',
  unit: 'item',
  rate: '',
  isActive: true,
  hasVariants: false,
  operationType: 'other',
  minQuantity: '1',
  maxQuantity: '',
  operatorPercent: '',
  categoryId: '',
  materialId: '',
  qtyPerItem: '1',
  consumptionMode: 'fixed',
  meterBasis: 'feed',
};

const bindingServiceForm: ServiceFormState = {
  ...emptyServiceForm,
  type: 'postprint',
  operationType: 'bind',
  unit: 'per_item',
  hasVariants: true,
};

const wideFormatServiceForm = (categoryId: number | '' = ''): ServiceFormState => ({
  ...emptyServiceForm,
  type: 'postprint',
  operationType: 'laminate',
  unit: 'per_meter',
  hasVariants: true,
  consumptionMode: 'roll_feed',
  meterBasis: 'feed',
  categoryId,
});

const serviceToFormState = (service: PricingService): ServiceFormState => ({
  name: service.name,
  type: service.type,
  unit: service.priceUnit ?? service.unit,
  rate: service.rate.toString(),
  isActive: service.isActive,
  hasVariants: false,
  operationType: service.operationType || 'other',
  minQuantity: service.minQuantity !== undefined ? String(service.minQuantity) : '1',
  maxQuantity: service.maxQuantity !== undefined ? String(service.maxQuantity) : '',
  operatorPercent: (service as any).operator_percent !== undefined ? String((service as any).operator_percent) : '',
  categoryId: service.categoryId != null ? service.categoryId : '',
  materialId: service.material_id != null ? service.material_id : '',
  qtyPerItem: service.qty_per_item != null ? String(service.qty_per_item) : '1',
  consumptionMode: (service.consumption_mode ?? 'fixed') as ServiceFormState['consumptionMode'],
  meterBasis: (service.meter_basis ?? 'feed') as ServiceFormState['meterBasis'],
});

interface ServicesManagementProps {
  showHeader?: boolean;
}

const ServicesManagement: React.FC<ServicesManagementProps> = ({ showHeader = true }) => {
  const [workspaceTab, setWorkspaceTab] = useState<ServicesWorkspaceTab>('ordinary');
  const [createMode, setCreateMode] = useState<CreateMode>('service');
  const [showBindingGuide, setShowBindingGuide] = useState(false);
  const [createSubmitting, setCreateSubmitting] = useState(false);
  // Управление состоянием
  const {
    state,
    setShowCreateService,
    setExpandedServiceId,
    setVolumeTiers,
    removeVolumeTiers,
    setTiersLoading,
    setActionError,
    setSuccess,
    setNewServiceForm,
    resetNewServiceForm,
    setEditingService,
    setEditingServiceForm,
    resetEditingService,
    setServiceSearch,
    setTypeFilter,
    setSortBy,
    setSortOrder,
  } = useServicesManagementState();

  const {
    services,
    loading: servicesLoading,
    error: servicesError,
    reload: reloadServices,
  } = usePricingServices(true);

  const [servicesWithVariants, setServicesWithVariants] = useState<Set<number>>(new Set());
  const [categories, setCategories] = useState<ServiceCategory[]>([]);
  const [materials, setMaterials] = useState<Array<{ id: number; name: string; sheet_width?: number | null }>>([]);

  const serviceCategoryAccordionId = useId();
  const [openServiceCategorySections, setOpenServiceCategorySections] = useState<Set<string>>(
    () => new Set()
  );

  const panelIdForServiceSection = useCallback(
    (key: string) => `panel-${serviceCategoryAccordionId}-${key}`.replace(/[:]/g, ''),
    [serviceCategoryAccordionId]
  );

  const toggleServiceCategorySection = useCallback((key: string) => {
    setOpenServiceCategorySections((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }, []);

  const loadCategories = useCallback(() => {
    getServiceCategories().then(setCategories).catch(() => setCategories([]));
  }, []);

  useEffect(() => {
    loadCategories();
  }, [loadCategories]);

  useEffect(() => {
    if (workspaceTab === 'bindings') {
      setOpenServiceCategorySections((prev) => new Set(prev).add(SVC_SECTION_BINDINGS));
    } else if (workspaceTab === 'wideformat') {
      setOpenServiceCategorySections((prev) => new Set(prev).add(SVC_SECTION_WIDEFORMAT));
    }
  }, [workspaceTab]);

  useEffect(() => {
    getMaterials()
      .then((res) => {
        const list = Array.isArray(res?.data) ? res.data : [];
        setMaterials(
          list.map((m: any) => ({
            id: m.id,
            name: m.name || `#${m.id}`,
            sheet_width: m.sheet_width != null ? Number(m.sheet_width) : null,
          }))
        );
      })
      .catch(() => setMaterials([]));
  }, []);

  const combinedError = state.actionError || servicesError;

  // Проверяем наличие вариантов для услуг одним батч-запросом (вместо N+1 GET на каждую услугу)
  const serviceIdsKey = useMemo(
    () =>
      services
        .map((s) => Number(s.id))
        .filter((id) => Number.isFinite(id) && id > 0)
        .sort((a, b) => a - b)
        .join(','),
    [services]
  );

  useEffect(() => {
    if (!serviceIdsKey) {
      setServicesWithVariants(new Set());
      return;
    }
    let cancelled = false;
    const ids = serviceIdsKey.split(',').map(Number);
    const checkVariants = async () => {
      const servicesWithVariantsSet = new Set<number>();
      const CHUNK_SIZE = 200;
      for (let i = 0; i < ids.length; i += CHUNK_SIZE) {
        const chunk = ids.slice(i, i + CHUNK_SIZE);
        try {
          const bundle = await getPricingServicesBundle(chunk);
          for (const id of chunk) {
            if ((bundle[id]?.variants?.length ?? 0) > 0) {
              servicesWithVariantsSet.add(id);
            }
          }
        } catch {
          // Игнорируем ошибки
        }
      }
      if (!cancelled) {
        setServicesWithVariants(servicesWithVariantsSet);
      }
    };
    void checkVariants();
    return () => {
      cancelled = true;
    };
  }, [serviceIdsKey]);

  // Хуки для операций
  const serviceOperations = useServiceOperations({
    onSuccess: (message) => {
      setSuccess(message);
      setTimeout(() => setSuccess(null), 3000);
    },
    onError: (message) => {
      setActionError(message);
      setTimeout(() => setActionError(null), 5000);
    },
    onReload: reloadServices,
    onServiceCreated: (serviceId) => {
      setServicesWithVariants((prev) => new Set(prev).add(serviceId));
    },
  });

  // Используем ref для стабильной ссылки на serviceOperations
  const serviceOperationsRef = useRef(serviceOperations);
  serviceOperationsRef.current = serviceOperations;

  const tierOperations = useTierOperations({
    onSuccess: (message) => {
      setSuccess(message);
      setTimeout(() => setSuccess(null), 3000);
    },
    onError: (message) => {
      setActionError(message);
      setTimeout(() => setActionError(null), 4000);
    },
    onTiersLoaded: (serviceId, tiers) => {
      setVolumeTiers(serviceId, tiers);
    },
    onTiersLoading: (serviceId, loading) => {
      setTiersLoading(serviceId, loading);
    },
  });

  // Обработчики
  const openEditService = useCallback((service: PricingService) => {
    setEditingService(service);
    setEditingServiceForm({
      ...serviceToFormState(service),
      hasVariants: servicesWithVariants.has(service.id),
    });
  }, [servicesWithVariants, setEditingService, setEditingServiceForm]);

  const saveEditService = useCallback(async () => {
    if (!state.editingService || !state.editingServiceForm) return;
    const editingIsBinding = isBindingService(state.editingService);
    if (editingIsBinding && bindingQuantityRangeInvalid(state.editingServiceForm.minQuantity, state.editingServiceForm.maxQuantity)) {
      return;
    }
    const payload = {
      name: state.editingServiceForm.name.trim(),
      type: editingIsBinding ? 'bind' : state.editingServiceForm.type,
      unit: editingIsBinding ? (state.editingServiceForm.unit || 'per_item') : state.editingServiceForm.unit,
      rate: Number(state.editingServiceForm.rate || 0),
      isActive: state.editingServiceForm.isActive,
      operationType: editingIsBinding ? 'bind' : (state.editingServiceForm.operationType || 'other'),
      minQuantity: state.editingServiceForm.minQuantity
        ? Number(state.editingServiceForm.minQuantity)
        : undefined,
      maxQuantity: state.editingServiceForm.maxQuantity
        ? Number(state.editingServiceForm.maxQuantity)
        : null,
      operator_percent: state.editingServiceForm.operatorPercent !== ''
        ? Number(state.editingServiceForm.operatorPercent) || 0
        : undefined,
      categoryId: state.editingServiceForm.categoryId !== '' ? state.editingServiceForm.categoryId : null,
      material_id: state.editingServiceForm.materialId !== '' ? state.editingServiceForm.materialId : null,
      qty_per_item: state.editingServiceForm.qtyPerItem !== '' && Number(state.editingServiceForm.qtyPerItem) > 0 ? Number(state.editingServiceForm.qtyPerItem) : undefined,
      consumption_mode: editingIsBinding
        ? 'fixed'
        : state.editingServiceForm.materialId !== ''
          ? state.editingServiceForm.consumptionMode
          : undefined,
      meter_basis: editingIsBinding
        ? undefined
        : state.editingServiceForm.materialId !== '' &&
          (state.editingServiceForm.consumptionMode === 'roll_feed' || state.editingServiceForm.unit === 'per_meter')
          ? state.editingServiceForm.meterBasis
          : undefined,
    };
    if (editingIsBinding) {
      await serviceOperationsRef.current.updateBinding(state.editingService.id, payload);
      if (state.editingServiceForm.hasVariants && !servicesWithVariants.has(state.editingService.id)) {
        try {
          await createServiceVariant(state.editingService.id, {
            variantName: 'Новый тип',
            parameters: {},
            sortOrder: 0,
            isActive: true,
          });
          await addRangeBoundary(state.editingService.id, payload.minQuantity ?? 1);
        } catch {
          // диапазон мог уже существовать
        }
      }
    } else {
      await serviceOperationsRef.current.updateService(state.editingService.id, payload);
    }
    resetEditingService();
  }, [servicesWithVariants, state.editingService, state.editingServiceForm, resetEditingService]);

  const createFormValid = useMemo(() => {
    const f = state.newServiceForm;
    const nameOk = f.name.trim().length > 0;
    const unitOk = (f.unit || '').trim().length > 0;
    const rateNum = Number(f.rate);
    const rateOk = f.rate !== '' && Number.isFinite(rateNum) && rateNum >= 0;
    const rangeOk = createMode !== 'binding' || !bindingQuantityRangeInvalid(f.minQuantity, f.maxQuantity);
    return nameOk && unitOk && rateOk && rangeOk;
  }, [createMode, state.newServiceForm]);

  const ensureWideFormatCategoryId = useCallback(async (): Promise<number | ''> => {
    const existing = findWideFormatCategory(categories);
    if (existing) return existing.id;
    try {
      const created = await createServiceCategory(WIDE_FORMAT_CATEGORY_NAME);
      setCategories((prev) => [...prev, created]);
      return created.id;
    } catch {
      return '';
    }
  }, [categories]);

  const openCreateModal = useCallback(
    async (mode: CreateMode) => {
      setCreateMode(mode);
      if (mode === 'binding') {
        const bindingsCategory = categories.find((category) => category.name.trim().toLowerCase() === 'переплёты');
        resetNewServiceForm({
          ...bindingServiceForm,
          unit: 'per_item',
          consumptionMode: 'fixed',
          categoryId: bindingsCategory?.id ?? '',
        });
      } else if (mode === 'wideformat') {
        const categoryId = await ensureWideFormatCategoryId();
        resetNewServiceForm(wideFormatServiceForm(categoryId));
      } else {
        resetNewServiceForm(emptyServiceForm);
      }
      setShowCreateService(true);
    },
    [categories, ensureWideFormatCategoryId, resetNewServiceForm, setShowCreateService]
  );

  const handleServiceCreate = useCallback(async () => {
    if (createSubmitting || !createFormValid) return;
    setCreateSubmitting(true);
    try {
      let categoryId =
        state.newServiceForm.categoryId !== '' ? state.newServiceForm.categoryId : undefined;
      if (createMode === 'wideformat' && categoryId == null) {
        const ensured = await ensureWideFormatCategoryId();
        categoryId = ensured === '' ? undefined : ensured;
      }
      const unit =
        createMode === 'binding'
          ? 'per_item'
          : createMode === 'wideformat'
          ? state.newServiceForm.unit || 'per_meter'
          : state.newServiceForm.unit || 'item';
      const payload = {
        name: state.newServiceForm.name.trim(),
        type: state.newServiceForm.type || 'postprint',
        unit,
        rate: Number(state.newServiceForm.rate || 0),
        isActive: state.newServiceForm.isActive,
        hasVariants: state.newServiceForm.hasVariants,
        operationType:
          createMode === 'wideformat'
            ? state.newServiceForm.operationType || 'laminate'
            : state.newServiceForm.operationType || 'other',
        minQuantity: state.newServiceForm.minQuantity
          ? Number(state.newServiceForm.minQuantity)
          : undefined,
        maxQuantity: state.newServiceForm.maxQuantity
          ? Number(state.newServiceForm.maxQuantity)
          : createMode === 'binding'
            ? null
            : undefined,
        operator_percent: state.newServiceForm.operatorPercent !== ''
          ? Number(state.newServiceForm.operatorPercent) || 0
          : undefined,
        categoryId,
        material_id: state.newServiceForm.materialId !== '' ? state.newServiceForm.materialId : undefined,
        qty_per_item: state.newServiceForm.qtyPerItem !== '' && Number(state.newServiceForm.qtyPerItem) > 0 ? Number(state.newServiceForm.qtyPerItem) : undefined,
        consumption_mode:
          createMode === 'binding'
            ? 'fixed'
            : createMode === 'wideformat'
            ? state.newServiceForm.consumptionMode || 'roll_feed'
            : state.newServiceForm.materialId !== ''
              ? state.newServiceForm.consumptionMode
              : undefined,
        meter_basis:
          createMode === 'binding'
            ? undefined
            : createMode === 'wideformat' ||
          (state.newServiceForm.materialId !== '' &&
            (state.newServiceForm.consumptionMode === 'roll_feed' ||
              state.newServiceForm.unit === 'per_meter' ||
              state.newServiceForm.unit === 'per_m2'))
            ? state.newServiceForm.meterBasis || 'feed'
            : undefined,
      };
      const created = createMode === 'binding'
        ? await serviceOperationsRef.current.createBinding(payload)
        : await serviceOperationsRef.current.createService(payload);

      if (created) {
        setShowCreateService(false);
        setCreateMode('service');
        resetNewServiceForm(emptyServiceForm);
        if (createMode === 'wideformat') setWorkspaceTab('wideformat');
        if (createMode === 'binding') setWorkspaceTab('bindings');
      }
    } finally {
      setCreateSubmitting(false);
    }
  }, [
    createSubmitting,
    createFormValid,
    createMode,
    state.newServiceForm,
    setShowCreateService,
    resetNewServiceForm,
    ensureWideFormatCategoryId,
  ]);

  const handleServiceDelete = useCallback(async (id: number, serviceName: string) => {
    await serviceOperationsRef.current.deleteService(id, serviceName);
    removeVolumeTiers(id);
    if (state.expandedServiceId === id) {
      setExpandedServiceId(null);
    }
  }, [removeVolumeTiers, state.expandedServiceId, setExpandedServiceId]); // serviceOperations через ref

  // Используем ref для стабильной ссылки на tierOperations
  const tierOperationsRef = useRef(tierOperations);
  tierOperationsRef.current = tierOperations;

  const handleToggleVolumeTiers = useCallback(async (serviceId: number) => {
    if (state.expandedServiceId === serviceId) {
      setExpandedServiceId(null);
      return;
    }
    setExpandedServiceId(serviceId);
    if (!state.volumeTiers[serviceId]) {
      await tierOperationsRef.current.loadTiers(serviceId);
    }
  }, [state.expandedServiceId, state.volumeTiers, setExpandedServiceId]); // tierOperations через ref

  const workspaceCounts = useMemo(() => {
    let ordinary = 0;
    let bindings = 0;
    let wideformat = 0;
    for (const s of services) {
      if (isBindingService(s)) bindings += 1;
      else if (isWideFormatService(s)) wideformat += 1;
      else ordinary += 1;
    }
    return { ordinary, bindings, wideformat };
  }, [services]);

  // Фильтрация и сортировка в рамках текущей вкладки
  const filteredServices = useMemo(() => {
    const scoped = services.filter((s) => {
      if (workspaceTab === 'bindings') return isBindingService(s);
      if (workspaceTab === 'wideformat') return !isBindingService(s) && isWideFormatService(s);
      return !isBindingService(s) && !isWideFormatService(s);
    });
    return filterAndSortServices(scoped, {
      search: state.serviceSearch,
      typeFilter: state.typeFilter,
      sortBy: state.sortBy,
      sortOrder: state.sortOrder,
    });
  }, [
    services,
    workspaceTab,
    state.serviceSearch,
    state.typeFilter,
    state.sortBy,
    state.sortOrder,
  ]);

  // Группировка по категориям для отображения (порядок: по sort_order категорий, затем "Без категории")
  const servicesByCategory = useMemo(() => {
    const order = new Map<number | null, number>();
    categories.forEach((c, i) => order.set(c.id, c.sortOrder ?? i));
    order.set(null, 1e9);
    const groups = new Map<string, { categoryId: number | null; categoryName: string; services: PricingService[] }>();
    for (const s of filteredServices) {
      const categoryId = s.categoryId ?? null;
      const categoryName = s.categoryName ?? 'Без категории';
      const key = categoryId !== null ? `id:${categoryId}` : 'none';
      if (!groups.has(key)) groups.set(key, { categoryId, categoryName, services: [] });
      groups.get(key)!.services.push(s);
    }
    return Array.from(groups.values()).sort(
      (a, b) => (order.get(a.categoryId) ?? 1e9) - (order.get(b.categoryId) ?? 1e9)
    );
  }, [filteredServices, categories]);

  const workspaceMeta = useMemo(() => {
    if (workspaceTab === 'bindings') {
      return {
        title: 'Переплёты',
        lead: 'Цена, материал и лимит страниц задаются на листе дерева. Группа — только имя.',
        createLabel: '+ Добавить переплёт',
        createMode: 'binding' as CreateMode,
        emptyTitle: 'Нет переплётов',
        emptyHint: 'Добавьте первый переплёт',
        hint: 'Эту услугу выбирает блок «Переплёт» в шаблоне многостраничного продукта.',
      };
    }
    if (workspaceTab === 'wideformat') {
      return {
        title: 'ШФП послепечатка',
        lead: 'Широкоформатная послепечатка: ламинация — тариф за пог. м подачи (per_meter). Варианты — разные ширины рулонов со склада.',
        createLabel: '+ Добавить ШФП',
        createMode: 'wideformat' as CreateMode,
        emptyTitle: 'Нет услуг ШФП',
        emptyHint: 'Добавьте ламинацию, резку или другую рулонную послепечатку',
        hint: 'Создайте услугу → варианты по ширинам → привяжите рулон. Цена ламинации — за пог. м; печать считается отдельно в м².',
      };
    }
    return {
      title: 'Обычные услуги',
      lead: 'Категории, поиск, таблица. Цены вариантов — в строке услуги («Диапазоны» / варианты).',
      createLabel: '+ Добавить услугу',
      createMode: 'service' as CreateMode,
      emptyTitle: 'Нет услуг',
      emptyHint: 'Начните с добавления первой услуги',
      hint: 'Базовая цена и единица — здесь. Привязка к продуктам — в карточке продукта при настройке.',
    };
  }, [workspaceTab]);

  // Рендеринг действий для строки услуги
  const renderActions = useCallback((service: PricingService) => (
    <div className="services-table__actions">
      <Button variant="secondary" size="sm" onClick={() => openEditService(service)} title="Редактировать услугу">
        <AppIcon name="edit" size="xs" /> Редактировать
      </Button>
      <Button
        variant="secondary"
        size="sm"
        title={service.isActive ? 'Сделать услугу неактивной' : 'Сделать услугу активной'}
        onClick={() => {
          const payload = { isActive: !service.isActive };
          if (isBindingService(service)) {
            void serviceOperationsRef.current.updateBinding(service.id, payload);
          } else {
            void serviceOperationsRef.current.updateService(service.id, payload);
          }
        }}
      >
        {service.isActive ? <><AppIcon name="ban" size="xs" /> Деактивировать</> : <><AppIcon name="check" size="xs" /> Активировать</>}
      </Button>
      <Button variant="secondary" size="sm" onClick={() => handleToggleVolumeTiers(service.id)} title="Объёмы и цены по диапазонам">
        <AppIcon name="chart" size="xs" /> Диапазоны
      </Button>
      <Button
        variant="error"
        size="sm"
        onClick={() => handleServiceDelete(service.id, service.name)}
        title="Удалить услугу"
        aria-label="Удалить услугу"
      >
        <AppIcon name="trash" size="xs" />
      </Button>
    </div>
  ), [openEditService, handleToggleVolumeTiers, handleServiceDelete]); // serviceOperations через ref

  // Рендеринг развернутой строки
  const renderExpandedRow = useCallback((service: PricingService) => {
    if (servicesWithVariants.has(service.id)) {
      return (
        <ServiceVariantsTable
          serviceId={service.id}
          serviceName={service.name}
          serviceMinQuantity={service.minQuantity}
          serviceMaxQuantity={service.maxQuantity}
          operationType={service.operationType}
          priceUnit={service.priceUnit}
          materials={materials}
        />
      );
    }
    return (
      <ServiceVolumeTiersPanel
        service={service}
        tiers={state.volumeTiers[service.id] || []}
        loading={!!state.tiersLoading[service.id]}
        onCreateTier={(payload) => tierOperationsRef.current.createTier(service.id, payload)}
        onUpdateTier={(tierId, payload) => tierOperationsRef.current.updateTier(service.id, tierId, payload)}
        onDeleteTier={(tierId) => tierOperationsRef.current.deleteTier(service.id, tierId)}
      />
    );
  }, [servicesWithVariants, state.volumeTiers, state.tiersLoading, materials]); // tierOperations через ref

  return (
    <div className="services-management sm-workspace">
      {showHeader && (
        <div className="services-header">
          <div className="services-header__title-row">
            <span className="services-header__icon"></span>
            <h1 className="services-header__title">Управление услугами</h1>
          </div>
          <p className="services-header__subtitle">Создание услуг и установка базовой стоимости</p>
        </div>
      )}

      <AutoCuttingPriceSidebar />

      {combinedError && (
        <div className="svc-error-banner" role="alert">
          {combinedError}
        </div>
      )}

      {state.success && (
        <Alert type="success" className="sm-flash sm-flash--success">{state.success}</Alert>
      )}

      {servicesLoading ? (
        <div className="sm-loading">
          <div className="sm-loading__inner">
            <div className="sm-loading__spinner" aria-hidden />
            <p className="sm-loading__text">Загрузка услуг…</p>
          </div>
        </div>
      ) : (
        <section className="sm-list-panel" aria-label="Справочник услуг">
          <header className="sm-list-panel__head">
            <h2 className="sm-list-panel__title">{workspaceTab === 'bindings' ? 'Переплёты' : 'Услуги'}</h2>
            <p className="sm-list-panel__lead">{workspaceMeta.lead}</p>
            {workspaceTab === 'bindings' && (
              <Button
                type="button"
                variant="secondary"
                size="sm"
                className="sm-list-panel__help"
                onClick={() => setShowBindingGuide(true)}
                title="Пошаговая настройка переплёта"
                aria-label="Пошаговая настройка переплёта"
              >
                ?
              </Button>
            )}
          </header>

          <div className="sm-workspace-tabs" role="tablist" aria-label="Разделы услуг">
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'ordinary'}
              className={`sm-workspace-tabs__tab${workspaceTab === 'ordinary' ? ' is-active' : ''}`}
              onClick={() =>setWorkspaceTab('ordinary')}
            >
              Обычные
              <span className="sm-workspace-tabs__count">{workspaceCounts.ordinary}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'bindings'}
              className={`sm-workspace-tabs__tab${workspaceTab === 'bindings' ? ' is-active' : ''}`}
              onClick={() => {
                setTypeFilter('all');
                setWorkspaceTab('bindings');
              }}
            >
              Переплёты
              <span className="sm-workspace-tabs__count">{workspaceCounts.bindings}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={workspaceTab === 'wideformat'}
              className={`sm-workspace-tabs__tab${workspaceTab === 'wideformat' ? ' is-active' : ''}`}
              onClick={() =>setWorkspaceTab('wideformat')}
            >
              ШФП
              <span className="sm-workspace-tabs__count">{workspaceCounts.wideformat}</span>
            </button>
          </div>

          {workspaceTab === 'ordinary' && (
            <ServiceCategoriesBlock categories={categories} onReload={loadCategories} />
          )}

          <ServicesFilters
            services={filteredServices}
            searchValue={state.serviceSearch}
            typeFilter={state.typeFilter}
            sortBy={state.sortBy}
            sortOrder={state.sortOrder}
            onSearchChange={setServiceSearch}
            onTypeFilterChange={setTypeFilter}
            onSortChange={(field, order) => {
              setSortBy(field);
              setSortOrder(order);
            }}
            createLabel={workspaceMeta.createLabel}
            showTypeFilters={workspaceTab !== 'bindings'}
            onCreateService={() => {
              void openCreateModal(workspaceMeta.createMode);
            }}
          />

          <p className="sm-hint-line">{workspaceMeta.hint}</p>

          {filteredServices.length > 0 ? (
            <>
              <div className="services-table-container sm-table-wrap">
                {workspaceTab === 'bindings' ? (
                  <ServicesTable
                    services={filteredServices}
                    layout="binding"
                    materialNameOf={(service) =>
                      materials.find((material) => material.id === service.material_id)?.name ?? null
                    }
                    expandedServiceId={state.expandedServiceId}
                    renderExpandedRow={renderExpandedRow}
                    renderActions={renderActions}
                  />
                ) : workspaceTab === 'wideformat' ? (
                  <ServiceCategoryTableSection
                    sectionKey={SVC_SECTION_WIDEFORMAT}
                    label="ШФП послепечатка"
                    count={filteredServices.length}
                    isOpen={openServiceCategorySections.has(SVC_SECTION_WIDEFORMAT)}
                    onToggle={toggleServiceCategorySection}
                    panelIdFor={panelIdForServiceSection}
                    services={filteredServices}
                    expandedServiceId={state.expandedServiceId}
                    renderExpandedRow={renderExpandedRow}
                    getServiceIcon={getServiceIcon}
                    getServiceTypeLabel={getServiceTypeLabel}
                    getUnitLabel={getUnitLabel}
                    renderActions={renderActions}
                  />
                ) : (
                  servicesByCategory.map((group) => {
                    const sKey = svcSectionKey(group.categoryId);
                    return (
                      <ServiceCategoryTableSection
                        key={sKey}
                        sectionKey={sKey}
                        label={group.categoryName}
                        count={group.services.length}
                        isOpen={openServiceCategorySections.has(sKey)}
                        onToggle={toggleServiceCategorySection}
                        panelIdFor={panelIdForServiceSection}
                        services={group.services}
                        expandedServiceId={state.expandedServiceId}
                        renderExpandedRow={renderExpandedRow}
                        getServiceIcon={getServiceIcon}
                        getServiceTypeLabel={getServiceTypeLabel}
                        getUnitLabel={getUnitLabel}
                        renderActions={renderActions}
                      />
                    );
                  })
                )}
              </div>
              <div className="services-table-footer sm-table-footer">
                <span>
                  Показано: <strong>{filteredServices.length}</strong>
                  {' · '}
                  вкладка «{workspaceMeta.title}»
                </span>
                <span>
                  Активных на вкладке:{' '}
                  <strong>{filteredServices.filter((s) => s.isActive).length}</strong>
                </span>
              </div>
            </>
          ) : (
            <div className="services-empty sm-empty-embedded">
              <div className="services-empty__icon"><AppIcon name="clipboard" size="lg" /></div>
              <h3 className="services-empty__title">
                {state.serviceSearch || state.typeFilter !== 'all'
                  ? 'Ничего не найдено'
                  : workspaceMeta.emptyTitle}
              </h3>
              <p className="services-empty__message">
                {state.serviceSearch || state.typeFilter !== 'all'
                  ? 'Попробуйте изменить поиск или фильтры'
                  : workspaceMeta.emptyHint}
              </p>
              {!state.serviceSearch && state.typeFilter === 'all' && (
                <Button
                  variant="primary"
                  onClick={() => {
                    void openCreateModal(workspaceMeta.createMode);
                  }}
                >
                  {workspaceMeta.createLabel}
                </Button>
              )}
            </div>
          )}
        </section>
      )}

      {showBindingGuide && (
        <Modal
          isOpen={true}
          title="Как настроить переплёт"
          size="lg"
          className="services-help-modal sm-ui-modal"
          onClose={() => setShowBindingGuide(false)}
        >
          <div className="services-help-intro">
            <p>
              Переплёт — это услуга, которую можно подключить к многостраничным продуктам: брошюрам, каталогам, дипломам и другим изделиям. Одна настроенная услуга может использоваться в нескольких продуктах.
            </p>
            <p>
              Настройка состоит из трёх частей: <strong>услуга</strong> задаёт способ расчёта, <strong>варианты</strong> — выбор конкретного переплёта и его цену, а <strong>шаблон продукта</strong> связывает переплёт с калькулятором.
            </p>
          </div>

          <ol className="services-help-steps">
            <li>
              <strong>Создайте услугу переплёта</strong>
              Нажмите «Добавить переплёт». Укажите понятное оператору название, например «Переплёт на пружину», и выберите категорию для группировки в списке услуг. Оставьте услугу активной: выключенная услуга не должна использоваться в расчёте.
            </li>
            <li>
              <strong>Выберите единицу цены и задайте базовую ставку</strong>
              Для обычного переплёта используйте <code>per_item</code> — «за изделие». Тогда стоимость растёт вместе с тиражом. Базовая цена применяется, если у услуги нет диапазонов тиража. Ограничения «Тираж заказа, от/до» задают, при каком количестве изделий доступна услуга; пустое «до» означает «без максимума».
            </li>
            <li>
              <strong>Решите, нужны ли варианты</strong>
              Выберите «Одна цена», если переплёт всегда одинаковый и клиенту нечего выбирать. Выберите «Дерево: вид → тип → лист», если есть разные материалы, размеры или цвета. Например: «Пружина» → «12 мм» → «Белая». При наличии дерева в заказе обязательно выбирается конечный вариант — <b>лист</b>.
            </li>
            <li>
              <strong>Соберите дерево вариантов</strong>
              Верхние строки нужны для группировки, а конечная строка «лист» обозначает конкретный выбор. <b>+ Лист</b> добавляет вложенный вариант, <b>+ Тип</b> — вариант на том же уровне, <b>×</b> удаляет строку. Цену, материал и ограничение страниц задавайте на листе, а не на группе «вид» или «тип».
            </li>
            <li>
              <strong>Настройте цены для разных тиражей</strong>
              Если цена не зависит от тиража, оставьте базовую ставку без диапазонов. Для скидки на больших тиражах нажмите «Добавить диапазон» и задайте нижнюю границу, например 1, 50 и 100. В каждой листовой строке укажите цену за одно изделие для этой границы. Система выберет диапазон с наибольшим «от», который не превышает тираж заказа: при тираже 60 сработает ставка «от 50», а при 100 — «от 100».
            </li>
            <li>
              <strong>Настройте материал и складское списание</strong>
              Материал можно задать на всей услуге, а на листе оставить «Как у услуги». Если у конкретного варианта другой расходник, выберите его непосредственно на листе. «Норма на изделие» означает, сколько материала списать со склада на одно изделие: например, 1 пружину. <b>Эта норма не умножает цену переплёта.</b> Если списание не нужно, выберите «Без списания».
            </li>
            <li>
              <strong>Ограничьте варианты по страницам, если это необходимо</strong>
              Поля «Страницы изделия, от/до» на листе ограничивают объём одного изделия. Указывайте полное число страниц <b>вместе с обложкой</b>, а не количество печатных листов. Например, диапазон 20–120 означает, что вариант подходит для изделия объёмом от 20 до 120 страниц при любом допустимом тираже. Пустые поля снимают ограничение.
            </li>
            <li>
              <strong>Подключите переплёт к шаблону продукта</strong>
              В шаблоне многостраничного продукта выберите созданную услугу в настройках переплёта (<code>service_id</code>) и, если используется дерево, вариант по умолчанию. Параметр <code>units_per_item</code> задаёт количество переплётов на одно изделие: обычно 1, для двух отдельных переплётов — 2. Это коэффициент цены, а не норма складского списания.
            </li>
            <li>
              <strong>Сохраните и проверьте расчёт</strong>
              Варианты сохраняются автоматически; дождитесь статуса «Сохранено». Откройте калькулятор продукта, выберите конечный вариант переплёта и проверьте малый и большой тиражи. Для примера ниже полезно проверить 1, 49, 50, 99 и 100 изделий: цена должна меняться только на границах 50 и 100. Также проверьте ограничение страниц и списание материала.
            </li>
          </ol>

          <section className="services-help-example" aria-labelledby="binding-guide-example">
            <h3 id="binding-guide-example">Пример настройки и расчёта</h3>
            <dl>
              <div><dt>Услуга</dt><dd>«Переплёт на пружину», единица <code>per_item</code></dd></div>
              <div><dt>Дерево</dt><dd>«Пружина» → «12 мм» → «Белая»</dd></div>
              <div><dt>Склад</dt><dd>Белая пружина 12 мм, норма списания — 1 шт. на изделие</dd></div>
              <div><dt>Диапазоны</dt><dd>от 1 — 0,20 BYN; от 50 — 0,18 BYN; от 100 — 0,15 BYN</dd></div>
              <div><dt>Заказ</dt><dd>100 изделий, <code>units_per_item = 1</code></dd></div>
            </dl>
            <div className="services-help-example__result">
              <strong>Стоимость: 100 × 0,15 × 1 = 15,00 BYN.</strong>
              <span>Со склада будет списано 100 пружин.</span>
            </div>
          </section>

          <div className="services-help-formula">
            <strong>Формула для «за изделие»:</strong>
            <code>ставка выбранного диапазона × тираж × units_per_item</code>
            <span>Тираж — сколько изделий заказали; страницы — объём одного изделия; складская норма — расход материала. Это три разных параметра.</span>
          </div>

          <section className="services-help-errors" aria-labelledby="binding-guide-errors">
            <h3 id="binding-guide-errors">Типичные ошибки</h3>
            <ul>
              <li><strong>Расчёт не принимает единицу.</strong> Для переплёта не используйте <code>per_sheet</code>, <code>per_meter</code>, <code>per_m2</code> или <code>per_cut</code>; выберите <code>per_item</code>.</li>
              <li><strong>Стоимость не умножается на тираж.</strong> Проверьте единицу: <code>fixed</code>, <code>per_order</code> и <code>per_hour</code> рассчитываются один раз на заказ.</li>
              <li><strong>Цена или материал не применяются.</strong> Убедитесь, что они заданы на конечном листе, а не только на группе «вид» или «тип».</li>
              <li><strong>Появляется «Выберите лист переплёта».</strong> В калькуляторе не выбран конечный вариант дерева. Выберите лист в заказе или задайте вариант по умолчанию в шаблоне.</li>
              <li><strong>Вариант недоступен.</strong> Проверьте активность услуги и вариантов, допустимый тираж и число страниц изделия вместе с обложкой.</li>
              <li><strong>Цена в несколько раз больше ожидаемой.</strong> Проверьте <code>units_per_item</code> в шаблоне продукта. Не переносите туда складскую норму: эти поля имеют разное назначение.</li>
            </ul>
          </section>
        </Modal>
      )}

      {/* Модальное окно создания услуги / переплёта / ШФП */}
      {state.showCreateService && (
        <Modal
          isOpen={true}
          title={createMode === 'binding' ? 'Новый переплёт' : 'Создание записи'}
          headerExtra={createMode === 'binding' ? (
            <Button
              type="button"
              variant="secondary"
              size="sm"
              onClick={() => setShowBindingGuide(true)}
              title="Пошаговая настройка переплёта"
              aria-label="Пошаговая настройка переплёта"
            >
              ?
            </Button>
          ) : undefined}
          size="md"
          className="services-create-modal sm-ui-modal"
          onClose={() => {
            setShowCreateService(false);
            setCreateMode('service');
            setCreateSubmitting(false);
            resetNewServiceForm(emptyServiceForm);
          }}
        >
          {createMode !== 'binding' && (
          <div className="services-create-modal__tabs" role="tablist" aria-label="Тип записи">
            <button
              type="button"
              role="tab"
              aria-selected={createMode === 'service'}
              className={`services-create-modal__tab${createMode === 'service' ? ' is-active' : ''}`}
              onClick={() =>{
                void openCreateModal('service');
              }}
            >
              Услуга
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={false}
              className="services-create-modal__tab"
              onClick={() =>{
                void openCreateModal('binding');
              }}
            >
              Переплёт
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={createMode === 'wideformat'}
              className={`services-create-modal__tab${createMode === 'wideformat' ? ' is-active' : ''}`}
              onClick={() =>{
                void openCreateModal('wideformat');
              }}
            >
              ШФП
            </button>
          </div>
          )}
          {createMode !== 'binding' && (
          <p className="services-create-modal__lead">
            {createMode === 'wideformat'
                ? 'Услуга ШФП: ламинация — per_meter (пог. м подачи), расход roll_feed. После создания добавьте варианты по ширинам и привяжите рулоны.'
                : 'Укажите название, единицу и цену. После создания привяжите услугу к продукту в карточке продукта.'}
          </p>
          )}
          <form
            className="services-create-modal__form"
            onSubmit={(e) => {
              e.preventDefault();
              void handleServiceCreate();
            }}
          >
            <ServiceForm
              value={state.newServiceForm}
              onChange={setNewServiceForm}
              categories={categories}
              materials={materials}
              variant={
                createMode === 'binding'
                  ? 'binding'
                  : createMode === 'wideformat'
                    ? 'wideformat'
                    : 'default'
              }
              autoFocusName
            />
            {createMode !== 'binding' && (
            <Alert type="info" className="mt-4">
              {createMode === 'wideformat'
                  ? 'Категория «ШФП послепечатка» создаётся автоматически. Цену за м² и рулоны настройте в вариантах услуги.'
                  : 'Категория нужна для удобной группировки в списке услуг при настройке продукта.'}
            </Alert>
            )}
            <div className="services-create-modal__footer">
              <Button
                variant="secondary"
                type="button"
                disabled={createSubmitting}
                onClick={() => {
                  setShowCreateService(false);
                  setCreateMode('service');
                  resetNewServiceForm(emptyServiceForm);
                }}
              >
                Отмена
              </Button>
              <Button
                variant="primary"
                type="submit"
                loading={createSubmitting}
                disabled={!createFormValid}
              >
                Создать
              </Button>
            </div>
          </form>
        </Modal>
      )}

      {/* Модальное окно редактирования услуги */}
      {state.editingService && state.editingServiceForm && (
        <Modal
          isOpen={true}
          title={
            isBindingService(state.editingService)
              ? `Переплёт: ${state.editingService.name}`
              : 'Редактирование услуги'
          }
          size="md"
          className="services-edit-modal sm-ui-modal"
          onClose={resetEditingService}
        >
          <ServiceForm
            value={state.editingServiceForm}
            onChange={setEditingServiceForm}
            categories={categories}
            materials={materials}
            variant={isBindingService(state.editingService) ? 'binding' : 'default'}
          />
          <div className="flex justify-end gap-2 w-full mt-4 pt-4 border-t">
            <Button variant="secondary" onClick={resetEditingService}>
              Отмена
            </Button>
            <Button
              variant="primary"
              disabled={
                isBindingService(state.editingService) &&
                bindingQuantityRangeInvalid(state.editingServiceForm.minQuantity, state.editingServiceForm.maxQuantity)
              }
              onClick={saveEditService}
            >
              Сохранить
            </Button>
          </div>
        </Modal>
      )}
    </div>
  );
};

export default ServicesManagement;
