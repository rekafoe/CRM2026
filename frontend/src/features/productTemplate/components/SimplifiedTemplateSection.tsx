import React, { useCallback, useMemo, useState, useEffect, useRef } from 'react'
import { Button, FormField, Alert } from '../../../components/common'
import type { CalculatorMaterial } from '../../../services/calculatorMaterialService'
import { getPaperTypesFromWarehouse, type PaperTypeForCalculator } from '../../../services/calculatorMaterialService'
import { getPrintTechnologies } from '../../../api'
import type { SimplifiedConfig, SimplifiedSizeConfig, ProductTypeId } from '../hooks/useProductTemplate'
import { sortSizesByArea, getEffectiveAllowedMaterialIds, getEffectiveFinishing } from '../hooks/useProductTemplate'
import type { UseSimplifiedTypesResult } from '../hooks/useSimplifiedTypes'
import { PrintPricesCard } from './PrintPricesCard'
import { UvPrintCard } from './UvPrintCard'
import type { SimplifiedRollM2Config, SimplifiedUvPrintConfig } from '../hooks/useProductTemplate'
import { MaterialsCard } from './MaterialsCard'
import { FinishingCard } from './FinishingCard'
import { SubtypeDesignsCard } from './SubtypeDesignsCard'
import { AddSizeModal, CopySizesModal } from './SizeModals'
import { type Tier, defaultTiers, normalizeTiers } from '../utils/tierManagement'
import { printTierColumnsForTechnology, unitPriceForTierColumn } from '../utils/derivePrintPricesFromCentral'
import { clonePrintBlockFromSize } from '../utils/clonePrintConfig'
import { computeItemsPerSheet } from './PrintSheetSection'
import { ImprovedPrintingCalculatorModal } from '../../../components/calculator/ImprovedPrintingCalculatorModal'
import { MultiPageStructureCard } from './MultiPageStructureCard'
import { MultiPagePagesTab } from './MultiPagePagesTab'
import {
  computeMultipageSheetsPerItem,
  resolveBlockPagesForPrint,
  resolveMultipageMinQty,
  resolveMultipagePageSplit,
} from '../../../utils/multipageProduct'
import './SimplifiedTemplateSection.css'

type PrintTechRow = {
  code: string
  name: string
  pricing_mode?: 'per_sheet' | 'per_meter' | 'per_m2' | string
  is_active?: number | boolean
  supports_duplex?: number | boolean
  supports_bw?: number | boolean
}
type PaperTypeRow = PaperTypeForCalculator
type ServiceRow = { 
  id: number; 
  name?: string; 
  service_name?: string;
  operationType?: string; 
  operation_type?: string; 
  type?: string;
  service_type?: string;
  priceUnit?: string; 
  price_unit?: string;
  unit?: string;
  categoryId?: number | null;
  category_id?: number | null;
  categoryName?: string | null;
  category_name?: string | null;
}

export type BindingServiceVariant = {
  id: number;
  variantName?: string;
  variant_name?: string;
  parentVariantId?: number | string | null;
  parent_variant_id?: number | string | null;
  isActive?: boolean;
  is_active?: boolean | number;
  parameters?: unknown;
  material_id?: number | null;
};

export type BindingServiceRow = {
  id: number;
  name: string;
  price_unit?: string | null;
  priceUnit?: string | null;
  min_quantity?: number | null;
  max_quantity?: number | null;
  minQuantity?: number | null;
  maxQuantity?: number | null;
  material_id?: number | null;
  variants?: BindingServiceVariant[];
};

export type SimplifiedEditorTab =
  | 'pages'
  | 'assembly'
  | 'print'
  | 'materials'
  | 'finishing'
  | 'design'
  | 'check'
export type SimplifiedChecklistState = {
  size: boolean
  print: boolean
  materials: boolean
  finishing: boolean
}

export type { ServiceRow }

interface Props {
  value: SimplifiedConfig
  onChange: (next: SimplifiedConfig) => void
  onSave: () => void
  saving: boolean
  allMaterials: CalculatorMaterial[]
  showPagesConfig?: boolean
  types: UseSimplifiedTypesResult
  services: ServiceRow[]
  /** ID продукта — нужен для привязки дизайнов к подтипу */
  productId?: number
  bindingServices?: BindingServiceRow[]
  onEditorTabChange?: (tab: SimplifiedEditorTab) => void
  onChecklistChange?: (checklist: SimplifiedChecklistState) => void
}

const uid = () => Date.now() + Math.floor(Math.random() * 1000)

function finishingListKey(rows: SimplifiedSizeConfig['finishing'] | undefined): string {
  return [...(rows ?? [])]
    .map((row) =>
      [
        Number(row.service_id),
        row.variant_id ?? '',
        row.units_per_item ?? '',
        row.is_required ? 1 : 0,
        row.show_on_site ? 1 : 0,
        row.price_unit ?? '',
        row.quantity_scope ?? '',
      ].join(':'),
    )
    .sort()
    .join('|')
}

const cloneSizeWithNewId = (size: SimplifiedSizeConfig): SimplifiedSizeConfig => ({
  ...size,
  id: uid(),
  print_prices: (size.print_prices || []).map((pp) => ({
    ...pp,
    tiers: (pp.tiers || []).map((t) => ({ ...t })),
  })),
  allowed_material_ids: [...(size.allowed_material_ids || [])],
  use_own_materials: size.use_own_materials,
  use_own_finishing: size.use_own_finishing,
  allowed_base_material_ids: [...(size.allowed_base_material_ids || [])],
  material_prices: (size.material_prices || []).map((mp) => ({
    ...mp,
    tiers: (mp.tiers || []).map((t) => ({ ...t })),
  })),
  finishing: (size.finishing || []).map((f) => ({ ...f })),
})


export const SimplifiedTemplateSection: React.FC<Props> = ({
  value,
  onChange,
  onSave,
  saving,
  allMaterials,
  showPagesConfig = true,
  types,
  services,
  productId,
  bindingServices = [],
  onEditorTabChange,
  onChecklistChange,
}) => {
  const {
    hasTypes,
    selectedTypeId,
    setSelectedTypeId,
    sizes,
    selectedSizeId,
    setSelectedSizeId,
    selected,
    effectiveConfig,
    pagesConfig,
    applyToCurrentConfig,
    updatePagesConfig,
    updateSize,
    removeSize,
    addType,
    setDefaultType,
    removeType,
  } = types

  // Эффективные материалы: общие типа или свои размера (флаг use_own_materials)
  const useOwnMaterials = useMemo(() => {
    if (!hasTypes || !selected) return true
    if (selected.use_own_materials === true) return true
    if (selected.use_own_materials === false) return false
    const common = effectiveConfig.common_allowed_material_ids
    return !common || common.length === 0
  }, [hasTypes, selected, selected?.use_own_materials, effectiveConfig.common_allowed_material_ids])

  const effectiveAllowedMaterialIds = useMemo(() => {
    if (!selected) return []
    if (useOwnMaterials) return selected.allowed_material_ids ?? []
    return effectiveConfig.common_allowed_material_ids ?? []
  }, [selected, useOwnMaterials, effectiveConfig.common_allowed_material_ids])

  const useOwnFinishing = useMemo(() => {
    if (!hasTypes || !selected) return true
    if (selected.use_own_finishing === true) return true
    if (selected.use_own_finishing === false) return false
    const common = effectiveConfig.common_finishing
    return !common || common.length === 0
  }, [hasTypes, selected, selected?.use_own_finishing, effectiveConfig.common_finishing])

  const effectiveFinishing = useMemo(
    () => (selected ? getEffectiveFinishing(effectiveConfig, selected) : []),
    [selected, effectiveConfig],
  )

  // Превью раскладки для текущего размера (override имеет приоритет над cut_margin/cut_gap)
  // Формула точно соответствует layoutCalculationService на бэкенде
  const layoutPreview = useMemo(() => {
    if (!selected || !selected.width_mm || !selected.height_mm) return null
    // Если задан ручной override — используем его без поиска материала
    if (selected.items_per_sheet_override != null && selected.items_per_sheet_override > 0) {
      return { n: selected.items_per_sheet_override, matName: null, sw: 0, sh: 0, isOverride: true, noMat: false }
    }
    const hasMatWithoutSheet = allMaterials.some(
      (m: any) => effectiveAllowedMaterialIds.includes(m.id) && !(Number(m.sheet_width) > 0 && Number(m.sheet_height) > 0),
    )
    const firstMat = allMaterials.find(
      (m: any) =>
        effectiveAllowedMaterialIds.includes(m.id) &&
        Number(m.sheet_width) > 0 &&
        Number(m.sheet_height) > 0,
    )
    if (!firstMat) return { n: 0, matName: null, sw: 0, sh: 0, isOverride: false, noMat: true, hasMatWithoutSheet }
    // Точная формула бэкенда: floor((sheet - margin*2) / (item + gap)) × оба поворота
    const margin = selected.cut_margin_mm != null && selected.cut_margin_mm > 0 ? selected.cut_margin_mm : 5
    const gap = selected.cut_gap_mm != null && selected.cut_gap_mm >= 0 ? selected.cut_gap_mm : 2
    const sw = Number((firstMat as any).sheet_width)
    const sh = Number((firstMat as any).sheet_height)
    const aw = sw - margin * 2
    const ah = sh - margin * 2
    const iw = selected.width_mm, ih = selected.height_mm
    const n1 = Math.floor(aw / (iw + gap)) * Math.floor(ah / (ih + gap))
    const n2 = Math.floor(aw / (ih + gap)) * Math.floor(ah / (iw + gap))
    const n = Math.max(1, n1, n2)
    return { n, matName: (firstMat as any).name ?? '?', sw, sh, isOverride: false, noMat: false, hasMatWithoutSheet: false }
  }, [selected, allMaterials, effectiveAllowedMaterialIds])

  const otherSizesForPrintCopy = useMemo(
    () =>
      sizes
        .filter((s) => selected && String(s.id) !== String(selected.id))
        .map((s) => ({
          id: s.id,
          label: s.label && String(s.label).trim() ? String(s.label) : `${s.width_mm}×${s.height_mm} мм`,
        })),
    [sizes, selected],
  )

  const handleCopyPrintFromSize = useCallback(
    (sourceSizeId: string | number) => {
      const source = sizes.find((s) => String(s.id) === String(sourceSizeId))
      if (!source || !selected) return
      const label =
        source.label && String(source.label).trim()
          ? String(source.label)
          : `${source.width_mm}×${source.height_mm} мм`
      if (
        !window.confirm(
          `Заменить настройки печати текущего размера копией из «${label}»? Материалы и отделка не изменятся.`,
        )
      ) {
        return
      }
      updateSize(selected.id, clonePrintBlockFromSize(source))
    },
    [sizes, selected, updateSize],
  )

  const updateEffectiveMaterials = useCallback(
    (ids: number[]) => {
      if (!selected) return
      if (useOwnMaterials) {
        updateSize(selected.id, { allowed_material_ids: ids })
      } else {
        applyToCurrentConfig((prev) => ({ ...prev, common_allowed_material_ids: ids }))
      }
    },
    [selected, useOwnMaterials, updateSize, applyToCurrentConfig],
  )

  const effectiveUvPrint = useMemo((): SimplifiedUvPrintConfig | undefined => {
    if (hasTypes && selectedTypeId != null) {
      return effectiveConfig.uv_print
    }
    return value.uv_print
  }, [hasTypes, selectedTypeId, effectiveConfig.uv_print, value.uv_print])

  const effectiveRollM2 = useMemo((): SimplifiedRollM2Config | undefined => {
    if (hasTypes && selectedTypeId != null) {
      return effectiveConfig.roll_m2
    }
    return value.roll_m2
  }, [hasTypes, selectedTypeId, effectiveConfig.roll_m2, value.roll_m2])

  const updateUvPrint = useCallback(
    (next: SimplifiedUvPrintConfig | undefined) => {
      const withLayoutFlag = (rest: SimplifiedConfig): SimplifiedConfig => {
        if (next?.mode === 'flatbed_m2') {
          return { ...rest, uv_print: next, roll_m2: undefined }
        }
        return next ? { ...rest, uv_print: next, roll_m2: undefined } : rest
      }
      if (hasTypes && selectedTypeId != null) {
        applyToCurrentConfig((prev) => {
          const { uv_print: _removedUv, roll_m2: _removedRoll, ...rest } = prev
          return withLayoutFlag(rest)
        })
      } else {
        const { uv_print: _removedUv, roll_m2: _removedRoll, ...rest } = value
        onChange(withLayoutFlag(rest))
      }
    },
    [hasTypes, selectedTypeId, applyToCurrentConfig, value, onChange],
  )

  const updateRollM2 = useCallback(
    (next: SimplifiedRollM2Config | undefined) => {
      const applyMode = (rest: SimplifiedConfig): SimplifiedConfig => {
        if (next?.mode === 'roll_wide_m2') {
          return { ...rest, roll_m2: next, uv_print: undefined }
        }
        return rest
      }
      if (hasTypes && selectedTypeId != null) {
        applyToCurrentConfig((prev) => {
          const { uv_print: _removedUv, roll_m2: _removedRoll, ...rest } = prev
          return applyMode(rest)
        })
      } else {
        const { uv_print: _removedUv, roll_m2: _removedRoll, ...rest } = value
        onChange(applyMode(rest))
      }
    },
    [hasTypes, selectedTypeId, applyToCurrentConfig, value, onChange],
  )

  const activeM2Mode = useMemo<'none' | 'uv' | 'roll'>(() => {
    if (effectiveUvPrint?.mode === 'flatbed_m2') return 'uv'
    if (effectiveRollM2?.mode === 'roll_wide_m2') return 'roll'
    return 'none'
  }, [effectiveUvPrint?.mode, effectiveRollM2?.mode])

  const setActiveM2Mode = useCallback(
    (mode: 'none' | 'uv' | 'roll') => {
      if (mode === 'uv') {
        updateUvPrint(
          effectiveUvPrint ?? {
            mode: 'flatbed_m2',
            layers: ['color', 'white', 'varnish'],
            default_passes: { color: 1, white: 1, varnish: 1 },
            dimensions_mode: 'custom_only',
          },
        )
        return
      }
      if (mode === 'roll') {
        updateRollM2({ mode: 'roll_wide_m2' })
        return
      }
      updateRollM2(undefined)
    },
    [effectiveUvPrint, updateRollM2, updateUvPrint],
  )

  const setUseOwnMaterials = useCallback(
    (v: boolean) => {
      if (!selected) return
      if (v) {
        const common = effectiveConfig.common_allowed_material_ids ?? []
        updateSize(selected.id, { use_own_materials: true, allowed_material_ids: [...common] })
      } else {
        updateSize(selected.id, { use_own_materials: false })
      }
    },
    [selected, effectiveConfig.common_allowed_material_ids, updateSize],
  )

  const updateEffectiveFinishing = useCallback(
    (finishing: SimplifiedSizeConfig['finishing']) => {
      if (!selected) return
      if (useOwnFinishing) {
        updateSize(selected.id, { finishing })
      } else {
        applyToCurrentConfig((prev) => ({ ...prev, common_finishing: finishing }))
      }
    },
    [selected, useOwnFinishing, updateSize, applyToCurrentConfig],
  )

  const setUseOwnFinishing = useCallback(
    (own: boolean) => {
      if (!selected) return
      if (own) {
        const common = effectiveConfig.common_finishing ?? []
        updateSize(selected.id, {
          use_own_finishing: true,
          finishing: common.map((row) => ({ ...row })),
        })
        return
      }
      const common = effectiveConfig.common_finishing ?? []
      if (common.length === 0) {
        const finishing = (selected.finishing ?? []).map((row) => ({ ...row }))
        const sharedKey = finishingListKey(finishing)
        applyToCurrentConfig((prev) => ({
          ...prev,
          common_finishing: finishing,
          sizes: (prev.sizes || []).map((size) => {
            if (String(size.id) === String(selected.id)) return { ...size, use_own_finishing: false }
            if (size.use_own_finishing === true || size.use_own_finishing === false) return size
            const own = size.finishing ?? []
            if (own.length === 0 || finishingListKey(own) === sharedKey) return size
            return { ...size, use_own_finishing: true }
          }),
        }))
        return
      }
      updateSize(selected.id, { use_own_finishing: false })
    },
    [selected, effectiveConfig.common_finishing, updateSize, applyToCurrentConfig],
  )

  const [paperTypes, setPaperTypes] = useState<PaperTypeRow[]>([])
  const [printTechs, setPrintTechs] = useState<PrintTechRow[]>([])
  const [loadingLists, setLoadingLists] = useState(false)
  const [showAddSize, setShowAddSize] = useState(false)
  const [newSize, setNewSize] = useState<{ label: string; width_mm: string; height_mm: string }>({ label: '', width_mm: '', height_mm: '' })
  const [showCopySizes, setShowCopySizes] = useState(false)
  const [copyFromTypeId, setCopyFromTypeId] = useState<ProductTypeId | null>(null)
  const [copySelectedSizeIds, setCopySelectedSizeIds] = useState<(number | string)[]>([])
  const [isMobile, setIsMobile] = useState(false)
  const [editorTab, setEditorTab] = useState<SimplifiedEditorTab>(() =>
    showPagesConfig ? 'pages' : 'print',
  )

  const multiPageStructure = value.multiPageStructure || {}
  const multiPageInnerBlock = multiPageStructure.innerBlock || { pagesSource: 'parameter' as const }

  const multiPageSheetsHint = useMemo(() => {
    const pagesRaw =
      multiPageInnerBlock.pagesSource === 'fixed' && multiPageInnerBlock.fixedPages
        ? Number(multiPageInnerBlock.fixedPages)
        : Number(pagesConfig?.default ?? pagesConfig?.options?.[0])
    if (!Number.isFinite(pagesRaw) || pagesRaw < 1) return null
    const pagesFromParameter = multiPageInnerBlock.pagesSource !== 'fixed' || !multiPageInnerBlock.fixedPages
    const split = resolveMultipagePageSplit({
      pagesCount: pagesRaw,
      multiPageStructure: multiPageStructure,
      pagesFromParameter,
    })
    const blockPages = resolveBlockPagesForPrint(split)
    const itemsPerSheet =
      layoutPreview?.n != null && layoutPreview.n > 0 && !layoutPreview.noMat ? layoutPreview.n : 1
    return {
      totalPages: split.totalPages,
      coverPages: split.coverPages,
      blockPages,
      itemsPerSheet,
      singleSheets: computeMultipageSheetsPerItem(blockPages, itemsPerSheet, false),
      duplexSheets: computeMultipageSheetsPerItem(blockPages, itemsPerSheet, true),
    }
  }, [
    multiPageInnerBlock,
    multiPageStructure,
    pagesConfig?.default,
    pagesConfig?.options,
    layoutPreview?.n,
    layoutPreview?.noMat,
  ])

  // Сборка шлёт несколько правок за одно действие. Каждая ложится на свежий шаблон,
  // а не на снимок рендера: иначе последняя стирает предыдущие.
  const latestValue = useRef(value)
  latestValue.current = value
  const updateMultiPageStructure = useCallback((patch: Partial<NonNullable<SimplifiedConfig['multiPageStructure']>>) => {
    const base = latestValue.current
    const next = {
      ...base,
      multiPageStructure: {
        ...(base.multiPageStructure || {}),
        ...patch,
      },
    }
    latestValue.current = next
    onChange(next)
  }, [onChange])

  const handleSelectType = useCallback(
    (typeId: ProductTypeId) => {
      setSelectedTypeId(typeId)
      const cfg = value.typeConfigs?.[String(typeId)]?.sizes ?? []
      setSelectedSizeId(cfg[0]?.id ?? null)
    },
    [value.typeConfigs, setSelectedTypeId, setSelectedSizeId],
  )

  // Восстанавливаем флаг взаимодействия с материалами при смене размера
  useEffect(() => {
    if (!selected) return
    if (effectiveAllowedMaterialIds.length > 0) {
      hasUserInteractedWithMaterialsRef.current = true
    }
  }, [selected, effectiveAllowedMaterialIds])

  const loadLists = useCallback(async () => {
    setLoadingLists(true)
    try {
      const [pt, techResp] = await Promise.all([
        getPaperTypesFromWarehouse(),
        getPrintTechnologies().then(r => (Array.isArray(r.data) ? r.data : [])),
      ])
      setPaperTypes(pt || [])
      setPrintTechs((techResp || []).filter((t: any) => t && t.code))

    } catch (error) {
      console.error('Ошибка загрузки списков:', error)
    } finally {
      setLoadingLists(false)
    }
  }, [])

  useEffect(() => {
    if (!loadingLists && (paperTypes.length === 0 || printTechs.length === 0)) {
      void loadLists()
    }
  }, [])

  // Отслеживание размера экрана для мобильной адаптации
  useEffect(() => {
    const checkMobile = () => {
      setIsMobile(window.innerWidth <= 768)
    }

    checkMobile()
    window.addEventListener('resize', checkMobile)

    return () => window.removeEventListener('resize', checkMobile)
  }, [])

  const openAddSize = useCallback(() => {
    setShowAddSize(true)
    if (paperTypes.length === 0 && printTechs.length === 0 && services.length === 0 && !loadingLists) {
      void loadLists()
    }
  }, [loadLists, loadingLists, paperTypes.length, printTechs.length, services.length])

  const commitAddSize = useCallback(() => {
    const w = Number(newSize.width_mm)
    const h = Number(newSize.height_mm)
    if (!newSize.label.trim() || !Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) {
      return
    }
    const size: SimplifiedSizeConfig = {
      id: uid(),
      label: newSize.label.trim(),
      width_mm: w,
      height_mm: h,
      min_qty: 1,
      max_qty: undefined,
      default_print: undefined,
      print_prices: [],
      allowed_material_ids: [],
      material_prices: [],
      finishing: [],
    }
    applyToCurrentConfig(prev => ({ ...prev, sizes: sortSizesByArea([...(prev.sizes || []), size]) }))
    setSelectedSizeId(size.id)
    setShowAddSize(false)
    setNewSize({ label: '', width_mm: '', height_mm: '' })
  }, [newSize.height_mm, newSize.label, newSize.width_mm, applyToCurrentConfig])

  const availableSourceTypes = useMemo(() => {
    if (!hasTypes || !value.types?.length) return []
    return value.types.filter((t) => t.id !== selectedTypeId)
  }, [hasTypes, value.types, selectedTypeId])

  const copySourceSizes = useMemo(() => {
    if (copyFromTypeId == null) return []
    return value.typeConfigs?.[String(copyFromTypeId)]?.sizes ?? []
  }, [value.typeConfigs, copyFromTypeId])

  const labelWithHint = useCallback((label: string, hint: string) => (
    <span className="simplified-label-with-hint">
      <span>{label}</span>
      <span className="simplified-label-hint" title={hint}>?</span>
    </span>
  ), [])

  const headerWithHint = useCallback((label: string, hint: string) => (
    <span className="simplified-label-with-hint">
      <strong>{label}</strong>
      <span className="simplified-label-hint" title={hint}>?</span>
    </span>
  ), [])

  const checklist = useMemo<SimplifiedChecklistState>(() => {
    if (!selected) {
      return {
        size: false,
        print: false,
        materials: false,
        finishing: false,
      }
    }
    const hasM2PrintMode = value.material_driven_printing !== true && activeM2Mode !== 'none'
    const printRows = Array.isArray(selected.print_prices) ? selected.print_prices : []
    const rowHasPrice = (row: (typeof printRows)[number]) =>
      Array.isArray(row.tiers) && row.tiers.some((tier) => Number(tier.unit_price ?? 0) > 0)
    const materialDrivenPrintReady = value.material_driven_printing === true && (() => {
      const codes = [...new Set(printRows.map((row) => String(row.technology_code || '').trim().toLowerCase()).filter(Boolean))]
      if (codes.length === 0) return false
      return codes.every((code) => {
        const technology = printTechs.find((item) => String(item.code || '').trim().toLowerCase() === code)
        if (technology && technology.pricing_mode !== 'per_sheet') return true
        return printRows.some((row) => String(row.technology_code || '').trim().toLowerCase() === code && rowHasPrice(row))
      })
    })()
    const hasPrint = hasM2PrintMode
      ? Boolean(selected.default_print?.technology_code)
      : value.material_driven_printing === true
        ? materialDrivenPrintReady
      : printRows.some(rowHasPrice)
    return {
      size: Boolean(String(selected.label || '').trim() && selected.width_mm > 0 && selected.height_mm > 0),
      print: hasPrint,
      materials: effectiveAllowedMaterialIds.length > 0,
      finishing: effectiveFinishing.length > 0,
    }
  }, [selected, effectiveAllowedMaterialIds, effectiveFinishing, activeM2Mode, value.material_driven_printing, printTechs])

  const quickTestPrintPreset = useMemo(() => {
    if (!selected) return null
    if (value.material_driven_printing !== true && activeM2Mode !== 'none') {
      const technology = selected.default_print?.technology_code || (activeM2Mode === 'uv' ? 'uv' : '')
      if (!technology) return null
      return {
        technology,
        color: 'color' as const,
        sides: 1 as const,
      }
    }
    const pp = selected.print_prices || []
    if (pp.length === 0) return null

    if (value.material_driven_printing === true) {
      const priced = pp.find((row) => (row.tiers || []).some((tier) => Number(tier.unit_price ?? 0) > 0))
      const row = priced || pp[0]
      if (!row) return null
      return {
        technology: row.technology_code || '',
        color: (row.color_mode as 'bw' | 'color') || 'color',
        sides: row.sides_mode === 'duplex' || row.sides_mode === 'duplex_bw_back' ? 2 : 1,
      }
    }

    const defaultTech = selected.default_print?.technology_code
    const byDefaultTech = defaultTech
      ? pp.filter((row) => String(row.technology_code || '').toLowerCase() === String(defaultTech).toLowerCase())
      : pp
    const nonZero = byDefaultTech.find((row) => (row.tiers || []).some((t) => Number(t.unit_price ?? 0) > 0))
    const row = nonZero || byDefaultTech[0] || pp[0]
    if (!row) return null
    return {
      technology: row.technology_code || defaultTech || '',
      color: (row.color_mode as 'bw' | 'color') || 'color',
      sides: row.sides_mode === 'duplex' || row.sides_mode === 'duplex_bw_back' ? 2 : 1,
    }
  }, [selected, activeM2Mode, value.material_driven_printing])

  const isMultipageEditorTab =
    showPagesConfig && (editorTab === 'pages' || editorTab === 'assembly')

  useEffect(() => {
    if (editorTab === 'design' && !(productId && selectedTypeId != null)) {
      setEditorTab('print')
    }
    if (!showPagesConfig && (editorTab === 'pages' || editorTab === 'assembly')) {
      setEditorTab('print')
    }
  }, [editorTab, productId, selectedTypeId, showPagesConfig])

  useEffect(() => {
    onEditorTabChange?.(editorTab)
  }, [editorTab, onEditorTabChange])

  useEffect(() => {
    onChecklistChange?.(checklist)
  }, [checklist, onChecklistChange])

  const openCopySizesModal = useCallback(() => {
    if (!availableSourceTypes.length) return
    const initialTypeId = availableSourceTypes[0]?.id ?? null
    const initialSizes = initialTypeId != null ? (value.typeConfigs?.[String(initialTypeId)]?.sizes ?? []) : []
    setCopyFromTypeId(initialTypeId)
    setCopySelectedSizeIds(initialSizes.map((s) => s.id))
    setShowCopySizes(true)
  }, [availableSourceTypes, value.typeConfigs])

  const closeCopySizesModal = useCallback(() => {
    setShowCopySizes(false)
    setCopyFromTypeId(null)
    setCopySelectedSizeIds([])
  }, [])

  const commitCopySizes = useCallback(() => {
    if (copyFromTypeId == null || copySelectedSizeIds.length === 0) return
    const sourceSizes = value.typeConfigs?.[String(copyFromTypeId)]?.sizes ?? []
    const selectedSourceSizes = sourceSizes.filter((s) => copySelectedSizeIds.includes(s.id))
    if (selectedSourceSizes.length === 0) return

    const cloned = selectedSourceSizes.map(cloneSizeWithNewId)
    applyToCurrentConfig((prev) => ({
      ...prev,
      sizes: sortSizesByArea([...(prev.sizes || []), ...cloned]),
    }))
    setSelectedSizeId(cloned[0]?.id ?? null)
    closeCopySizesModal()
  }, [applyToCurrentConfig, closeCopySizesModal, copyFromTypeId, copySelectedSizeIds, setSelectedSizeId, value.typeConfigs])

  useEffect(() => {
    if (!showCopySizes || copyFromTypeId == null) return
    const sourceSizes = value.typeConfigs?.[String(copyFromTypeId)]?.sizes ?? []
    setCopySelectedSizeIds((prev) => {
      const filtered = prev.filter((id) => sourceSizes.some((s) => String(s.id) === String(id)))
      if (filtered.length > 0) return filtered
      return sourceSizes.map((s) => s.id)
    })
  }, [copyFromTypeId, showCopySizes, value.typeConfigs])

  // Колонки тиража. Без технологии — первая строка размера (отделка).
  // С технологией — её собственные ступени, иначе «Заполнить из центральных цен»
  // пишет цены в строки, а таблица продолжает показывать чужие границы.
  const getSizeRanges = useCallback((size: SimplifiedSizeConfig, technologyCode?: string): Tier[] => {
    if (technologyCode) {
      const tiers = printTierColumnsForTechnology(size, technologyCode)
      if (tiers && tiers.length > 0) return normalizeTiers(tiers)
    }
    if (size.print_prices.length > 0 && size.print_prices[0].tiers.length > 0) {
      return normalizeTiers(size.print_prices[0].tiers)
    }
    return defaultTiers()
  }, [])

  // Обновить диапазоны только в печати (материалы имеют фиксированные стандартные диапазоны SRA3)
  const updateSizeRanges = useCallback((sizeId: number | string, newRanges: Tier[], technologyCode?: string) => {
    const size = sizes.find(s => String(s.id) === String(sizeId))
    if (!size) return

    const onlyTechnology = String(technologyCode || '').trim().toLowerCase()
    const updatedPrintPrices = size.print_prices.map(pp => {
      if (onlyTechnology && String(pp.technology_code || '').trim().toLowerCase() !== onlyTechnology) {
        return pp
      }
      // Общие колонки технологии могут быть шире, чем ступени этой цветности.
      // Берём действующую цену порога (cover), а не 0 — иначе duplex/чб на новых
      // min_qty из color_single сохраняются бесплатными.
      const newTiers = newRanges.map(r => ({
        ...r,
        unit_price: unitPriceForTierColumn(pp.tiers, Number(r.min_qty)),
      }))
      return { ...pp, tiers: newTiers }
    })

    updateSize(sizeId, { print_prices: updatedPrintPrices })
  }, [sizes, updateSize])

  // Отслеживание взаимодействия пользователя с материалами
  const hasUserInteractedWithMaterialsRef = useRef(false)

  // Отслеживание взаимодействия пользователя с услугами для каждого размера отдельно
  // Ключ - ID размера, значение - был ли пользователь взаимодействовал с услугами
  const hasUserInteractedWithServicesRef = useRef<Map<string | number, boolean>>(new Map())
  
  // Восстанавливаем флаг взаимодействия при смене размера
  useEffect(() => {
    if (!selected) return
    const hasMaterials = effectiveAllowedMaterialIds.length > 0
    // Если размер уже был настроен (есть print_prices или material_prices), 
    // и finishing пустой - значит пользователь явно удалил все услуги
    const hasOtherData = (selected.print_prices && selected.print_prices.length > 0) || 
                        (selected.material_prices && selected.material_prices.length > 0) || hasMaterials
    
    if (hasOtherData && selected.finishing && selected.finishing.length === 0) {
      // Размер был настроен, но услуг нет - пользователь явно удалил их
      hasUserInteractedWithServicesRef.current.set(selected.id, true)
    } else if (selected.finishing && selected.finishing.length > 0) {
      // Есть сохраненные услуги - пользователь выбирал их
      hasUserInteractedWithServicesRef.current.set(selected.id, true)
    }
    // Если размер новый (нет других данных) и finishing пустой - не помечаем как взаимодействие
  }, [selected, effectiveAllowedMaterialIds])
  
  useEffect(() => {
    if (!selected || services.length === 0) return
    
    // Проверяем, взаимодействовал ли пользователь с услугами для этого размера
    const hasInteracted = hasUserInteractedWithServicesRef.current.get(selected.id) || false
    if (hasInteracted) return

    // Если уже есть сохраненные finishing, значит пользователь уже выбирал услуги
    if (selected.finishing && selected.finishing.length > 0) {
      hasUserInteractedWithServicesRef.current.set(selected.id, true)
      return
    }

    // Проверяем, был ли размер настроен ранее (есть другие данные)
    const hasMaterials = effectiveAllowedMaterialIds.length > 0
    const hasOtherData = (selected.print_prices && selected.print_prices.length > 0) || 
                        (selected.material_prices && selected.material_prices.length > 0) || hasMaterials
    
    // Если размер был настроен, но услуг нет - не добавляем автоматически
    // (пользователь мог явно удалить их)
    if (hasOtherData) {
      hasUserInteractedWithServicesRef.current.set(selected.id, true)
      return
    }

    // По умолчанию услуги не добавляем — послепечатные включаются вручную
  }, [services, selected, effectiveAllowedMaterialIds, getSizeRanges, updateSize])

  return (
    <div className="simplified-template simplified-template--pricing">
      <div className="simplified-template__header">
        <div>
          <h3>
            {headerWithHint(
              'Упрощённый калькулятор',
              'Настройка по размерам: печать, материалы и услуги. Обязательная услуга всегда входит в расчёт с заданным количеством.',
            )}
          </h3>
        </div>
        <div className="simplified-template__header-actions">
          <label
            className="simplified-template__material-routing-toggle"
            title="Технология печати и конкретная ширина материала определяются сервером по типу выбранного материала"
          >
            <input
              type="checkbox"
              checked={value.material_driven_printing === true}
              onChange={(event) =>
                onChange({
                  ...value,
                  material_driven_printing: event.target.checked || undefined,
                })
              }
            />
            <span>Печать определяется материалом</span>
          </label>
          <Button
            variant="primary"
            onClick={onSave}
            disabled={saving}
            className="simplified-template__save-btn"
          >
            Сохранить
          </Button>
        </div>
      </div>

      <div className="product-tabs simplified-template__editor-tabs">
        {showPagesConfig && (
          <>
            <button
              type="button"
              className={`product-tab ${editorTab === 'pages' ? 'product-tab--active' : ''}`}
              onClick={() =>setEditorTab('pages')}
            >
              Страницы
            </button>
            <button
              type="button"
              className={`product-tab ${editorTab === 'assembly' ? 'product-tab--active' : ''}`}
              onClick={() =>setEditorTab('assembly')}
            >
              Сборка
            </button>
          </>
        )}
        <button
          type="button"
          className={`product-tab ${editorTab === 'print' ? 'product-tab--active' : ''}`}
          onClick={() =>setEditorTab('print')}
        >
          Печать
        </button>
        <button
          type="button"
          className={`product-tab ${editorTab === 'materials' ? 'product-tab--active' : ''}`}
          onClick={() =>setEditorTab('materials')}
        >
          Материалы
        </button>
        <button
          type="button"
          className={`product-tab ${editorTab === 'finishing' ? 'product-tab--active' : ''}`}
          onClick={() =>setEditorTab('finishing')}
        >
          Услуги
        </button>
        {productId && selectedTypeId != null && (
          <button
            type="button"
            className={`product-tab ${editorTab === 'design' ? 'product-tab--active' : ''}`}
            onClick={() =>setEditorTab('design')}
          >
            Дизайны
          </button>
        )}
        <button
          type="button"
          className={`product-tab ${editorTab === 'check' ? 'product-tab--active' : ''}`}
          onClick={() =>setEditorTab('check')}
        >
          Проверка
        </button>
      </div>

      {isMultipageEditorTab && (
        <div className="simplified-template__multipage-panel">
          {editorTab === 'pages' && multiPageStructure.notebook?.use_sheets === true && multiPageStructure.coverChoice !== 'ready' && (
            <div className="simplified-card">
              <div className="simplified-card__header">
                <h4 className="simplified-card__title-inline">Листы блока</h4>
              </div>
              <div className="simplified-card__content">
                <p className="param-hint">
                  Блок задан листами, поле «Страницы» в калькуляторе скрыто. Число листов по умолчанию —
                  в «Сборке», сейчас {multiPageStructure.notebook?.sheets ?? 50}. Страницы изделия расчёт
                  выводит сам: листы × 2 и два картона обложки.
                </p>
              </div>
            </div>
          )}
          {editorTab === 'pages' && !(multiPageStructure.notebook?.use_sheets === true && multiPageStructure.coverChoice !== 'ready') && (
            <MultiPagePagesTab pagesConfig={pagesConfig} onChange={updatePagesConfig} />
          )}
          {editorTab === 'assembly' && (
            <div className="simplified-card">
              <div className="simplified-card__header">
                <div>
                  {headerWithHint(
                    'Сборка изделия',
                    'Внутренний блок, обложка и переплёт. Другой переплёт — отдельный продукт в каталоге.',
                  )}
                </div>
              </div>
              <div className="simplified-card__content">
                <MultiPageStructureCard
                  structure={multiPageStructure}
                  onChange={updateMultiPageStructure}
                  pagesHint={multiPageSheetsHint}
                  allMaterials={allMaterials}
                  preferredMaterialIds={effectiveAllowedMaterialIds}
                  paperTypes={paperTypes}
                  printTechs={printTechs}
                  bindingServices={bindingServices}
                  services={services}
                  selectedSize={selected ?? null}
                  priceTypeMultipliers={value.price_type_multipliers}
                  onPriceTypeMultipliers={(next) => {
                    const base = latestValue.current
                    const updated = { ...base, price_type_multipliers: next }
                    latestValue.current = updated
                    onChange(updated)
                  }}
                />
              </div>
            </div>
          )}
        </div>
      )}

      {!isMultipageEditorTab && (
      <div className="simplified-template__grid">
        <div className="simplified-template__sizes">
          <div className="simplified-template__sizes-header">
            <div className="simplified-template__sizes-title">Обрезные форматы</div>
            <div className="simplified-template__sizes-actions">
              <Button
                variant="secondary"
                size="sm"
                onClick={openAddSize}
                className="simplified-template__action-btn"
              >
                Добавить размер
              </Button>
              {hasTypes && availableSourceTypes.length > 0 && (
                <Button
                  variant="secondary"
                  size="sm"
                  onClick={openCopySizesModal}
                  className="simplified-template__action-btn"
                >
                  Скопировать из типа
                </Button>
              )}
            </div>
          </div>
          {sizes.length === 0 ? (
            <div className="simplified-template__sizes-empty text-muted text-sm" style={{ padding: 12 }}>
              Нет размеров.
            </div>
          ) : (
            sizes.map(s => (
              <div
                key={s.id}
                role="button"
                tabIndex={0}
                className={`simplified-size ${String(selectedSizeId) === String(s.id) ? 'simplified-size--active' : ''}`}
                onClick={() =>setSelectedSizeId(s.id)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault()
                    setSelectedSizeId(s.id)
                  }
                }}
              >
                <div className="simplified-size__top">
                  <div className="simplified-size__label">{s.label}</div>
                  <button
                    type="button"
                    className="simplified-size__delete"
                    title="Удалить размер"
                    onClick={(e) =>{
                      e.stopPropagation()
                      removeSize(s.id)
                    }}
                  >
                    ×
                  </button>
                </div>
                <div className="simplified-size__meta">{s.width_mm}×{s.height_mm}</div>
              </div>
            ))
          )}
        </div>

        <div className="simplified-template__editor">
          {!selected ? (
            <Alert type="info">
              {sizes.length === 0 ? 'Добавьте размер.' : 'Выберите размер.'}
            </Alert>
          ) : (
              <>
                {editorTab === 'print' && (
                  <div className="simplified-card simplified-card--size">
                    <div className="simplified-card__header">
                      <div>
                        {headerWithHint('Размер', 'Название и габариты (мм).')}
                      </div>
                    </div>
                    <div className="simplified-card__content simplified-form-grid">
                      <FormField label="Название">
                        <input
                          className="form-input simplified-size-input simplified-size-input--name"
                          value={selected.label}
                          onChange={(e) => updateSize(selected.id, { label: e.target.value })}
                        />
                      </FormField>
                      <FormField label="Ширина, мм">
                        <input
                          className="form-input form-input--compact simplified-size-input"
                          value={String(selected.width_mm)}
                          onChange={(e) => updateSize(selected.id, { width_mm: Number(e.target.value) || 0 })}
                        />
                      </FormField>
                      <FormField label="Высота, мм">
                        <input
                          className="form-input form-input--compact simplified-size-input"
                          value={String(selected.height_mm)}
                          onChange={(e) => updateSize(selected.id, { height_mm: Number(e.target.value) || 0 })}
                        />
                      </FormField>
                      <FormField
                        label={labelWithHint(
                          'Мин. тираж',
                          showPagesConfig
                            ? 'Минимум экземпляров (альбомов). По умолчанию 1; раскладка «шт/лист» на многостраничные не влияет.'
                            : 'Пусто или как раскладка — рекомендуемый тираж одного листа. Меньше можно ввести: цена считается как для этого количества. Другое число — обязательный минимум.',
                        )}
                      >
                        <input
                          className="form-input form-input--compact simplified-size-input"
                          type="number"
                          min="1"
                          placeholder={showPagesConfig ? '1' : 'по раскладке'}
                          title={
                            showPagesConfig
                              ? 'Минимум экземпляров. Для многостраничных не привязывается к раскладке на лист.'
                              : 'Пусто или как раскладка — рекомендуемый тираж одного листа. Меньше можно ввести: цена считается как для этого количества. Другое число — обязательный минимум.'
                          }
                          value={selected.min_qty !== undefined ? String(selected.min_qty) : ''}
                          onChange={(e) =>
                            updateSize(selected.id, {
                              min_qty: e.target.value ? Number(e.target.value) : undefined,
                            })
                          }
                        />
                      </FormField>
                      <FormField label="Макс. тираж">
                        <input
                          className="form-input form-input--compact simplified-size-input"
                          type="number"
                          min="1"
                          value={selected.max_qty !== undefined ? String(selected.max_qty) : ''}
                          onChange={(e) =>
                            updateSize(selected.id, {
                              max_qty: e.target.value ? Number(e.target.value) : undefined,
                            })
                          }
                        />
                      </FormField>
                      <FormField label={labelWithHint('Отступ резки, мм', 'Отступ с каждой стороны листа (мм). По умолчанию 5 мм. Для наклеек с плоттерной резкой — 15 мм.')}>
                        <input
                          className="form-input form-input--compact simplified-size-input"
                          type="number"
                          min="1"
                          max="50"
                          placeholder="5"
                          title="Отступ с каждой стороны листа (мм). По умолчанию 5 мм. Для наклеек с плоттерной резкой — 15 мм."
                          value={selected.cut_margin_mm !== undefined ? String(selected.cut_margin_mm) : ''}
                          onChange={(e) =>
                            updateSize(selected.id, {
                              cut_margin_mm: e.target.value ? Number(e.target.value) : undefined,
                              ...(selected.items_per_sheet_override == null ? { min_qty: undefined } : {}),
                            })
                          }
                        />
                      </FormField>
                      <FormField label={labelWithHint('Зазор между изделиями, мм', 'Зазор между изделиями при раскладке (мм). По умолчанию 2 мм.')}>
                        <input
                          className="form-input form-input--compact simplified-size-input"
                          type="number"
                          min="0"
                          max="30"
                          placeholder="2"
                          title="Зазор между изделиями при раскладке (мм). По умолчанию 2 мм."
                          value={selected.cut_gap_mm !== undefined ? String(selected.cut_gap_mm) : ''}
                          onChange={(e) =>
                            updateSize(selected.id, {
                              cut_gap_mm: e.target.value !== '' ? Number(e.target.value) : undefined,
                              ...(selected.items_per_sheet_override == null ? { min_qty: undefined } : {}),
                            })
                          }
                        />
                      </FormField>
                      {!showPagesConfig && (
                        <FormField label={labelWithHint('Норма вместимости на лист', 'Ручной override: сколько изделий помещается на лист. Пусто = считать по отступу и зазору автоматически. Значение также записывается в мин. тираж.')}>
                          <input
                            className="form-input form-input--compact simplified-size-input"
                            type="number"
                            min="1"
                            placeholder="авто"
                            title="Ручной override: сколько изделий помещается на лист. Перекрывает автоматический расчёт по отступам и зазорам."
                            value={selected.items_per_sheet_override !== undefined ? String(selected.items_per_sheet_override) : ''}
                            onChange={(e) => {
                              const val = e.target.value !== '' ? Number(e.target.value) : undefined
                              updateSize(selected.id, {
                                items_per_sheet_override: val,
                                min_qty: val,
                              })
                            }}
                          />
                        </FormField>
                      )}
                    </div>
                    {layoutPreview && !layoutPreview.noMat && (
                      <div className={`simplified-layout-preview${layoutPreview.isOverride ? ' simplified-layout-preview--override' : ''}`}>
                        <span className="simplified-layout-preview__label">Раскладка</span>
                        <span className="simplified-layout-preview__value">
                          <strong>{layoutPreview.n} шт/лист</strong>
                          {layoutPreview.isOverride ? (
                            <span style={{ color: '#7c3aed', marginLeft: 6 }}>ручная норма</span>
                          ) : (
                            <>
                              {layoutPreview.matName && (
                                <span className="text-muted">· {layoutPreview.matName} ({layoutPreview.sw}×{layoutPreview.sh} мм)</span>
                              )}
                              {(selected.cut_margin_mm != null && selected.cut_margin_mm !== 5) && (
                                <span style={{ color: '#e65100', marginLeft: 6 }}>отступ {selected.cut_margin_mm} мм</span>
                              )}
                              {(selected.cut_gap_mm != null && selected.cut_gap_mm !== 2) && (
                                <span style={{ color: '#e65100', marginLeft: 6 }}>зазор {selected.cut_gap_mm} мм</span>
                              )}
                            </>
                          )}
                        </span>
                      </div>
                    )}
                  </div>
                )}

                {editorTab === 'check' && (
                  <div className="simplified-card simplified-card--inline-calculator">
                    <div className="simplified-card__header">
                      <div>
                        {headerWithHint(
                          'Быстрый просчёт продукта',
                          'Полноценный improved printing калькулятор внутри страницы для проверки расчёта.',
                        )}
                      </div>
                    </div>
                    <div className="simplified-card__content">
                      {productId ? (
                        <ImprovedPrintingCalculatorModal
                          isOpen
                          embedded
                          readOnlyTestMode
                          onClose={() => {}}
                          onAddToOrder={() => {}}
                          initialProductId={productId}
                          initialTestConfig={{
                            typeId: selectedTypeId != null ? Number(selectedTypeId) : undefined,
                            sizeId: selected?.id,
                            printTechnology: quickTestPrintPreset?.technology,
                            printColorMode: quickTestPrintPreset?.color,
                            sides: quickTestPrintPreset?.sides as 1 | 2 | undefined,
                            quantity: selected
                              ? resolveMultipageMinQty(selected, { multipageLike: showPagesConfig })
                              : 1,
                            pages: showPagesConfig ? (pagesConfig.default ?? pagesConfig.options?.[0] ?? undefined) : undefined,
                          }}
                        />
                      ) : (
                        <Alert type="info">Невозможно открыть калькулятор: отсутствует ID продукта.</Alert>
                      )}
                    </div>
                  </div>
                )}

                {editorTab === 'print' && value.material_driven_printing !== true && (
                  <div className="simplified-card">
                    <div className="simplified-card__header">
                      <div>
                        {headerWithHint(
                          'Режим m²-печати',
                          'Выберите профиль m²: УФ-планшет или ШФП рулон. В режиме m² листовые print_prices не используются.',
                        )}
                      </div>
                    </div>
                    <div className="simplified-card__content simplified-form-grid">
                      <FormField label="Профиль">
                        <select
                          className="form-input"
                          value={activeM2Mode}
                          onChange={(e) => setActiveM2Mode(e.target.value as 'none' | 'uv' | 'roll')}
                        >
                          <option value="none">Стандартный (лист/метр)</option>
                          <option value="uv">УФ-планшет (flatbed_m2)</option>
                          <option value="roll">ШФП рулон (roll_wide_m2)</option>
                        </select>
                      </FormField>
                      {activeM2Mode !== 'none' && (
                        <FormField label="Технология печати">
                          <select
                            className="form-input"
                            value={selected.default_print?.technology_code || ''}
                            onChange={(e) => {
                              const technologyCode = e.target.value
                              if (!technologyCode) {
                                updateSize(selected.id, { default_print: undefined })
                                return
                              }
                              updateSize(selected.id, {
                                default_print: {
                                  technology_code: technologyCode,
                                  color_mode: 'color',
                                  sides_mode: 'single',
                                },
                              })
                            }}
                            disabled={loadingLists}
                          >
                            <option value="">-- Выберите технологию --</option>
                            {printTechs
                              .filter((tech) => (tech.is_active ?? 1) !== 0 && tech.pricing_mode === 'per_m2')
                              .map((tech) => (
                                <option key={tech.code} value={tech.code}>
                                  {tech.name}
                                </option>
                              ))}
                          </select>
                        </FormField>
                      )}
                      {activeM2Mode === 'roll' && (
                        <div className="text-muted text-sm">
                          Для roll_wide_m2 используются только color-ставки из «Цен печати» и ступени по total_m².
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {editorTab === 'print' && value.material_driven_printing !== true && activeM2Mode === 'uv' && (
                  <UvPrintCard config={effectiveUvPrint} onChange={updateUvPrint} />
                )}

                {editorTab === 'print' && value.material_driven_printing !== true && activeM2Mode === 'roll' && (
                  <Alert type="info">
                    Листовые цены по размерам скрыты в режиме «ШФП рулон (m²)». Используется централизованный профиль m².
                  </Alert>
                )}

                {editorTab === 'print' && value.material_driven_printing === true && (
                  <Alert type="info">
                    Технологию выбирает тип материала: помещение и улица могут печататься по-разному.
                    Для каждой листовой технологии укажите цену ниже. Погонные метры и м² берутся из центральных тарифов.
                  </Alert>
                )}

                {editorTab === 'print' && (value.material_driven_printing === true || activeM2Mode === 'none') && (
                  <PrintPricesCard
                    selected={selected}
                    printTechs={printTechs}
                    loadingLists={loadingLists}
                    isMobile={isMobile}
                    materialDriven={value.material_driven_printing === true}
                    updateSize={updateSize}
                    getSizeRanges={getSizeRanges}
                    updateSizeRanges={updateSizeRanges}
                    allMaterials={allMaterials}
                    allowedMaterialIds={effectiveAllowedMaterialIds}
                    otherSizesForPrintCopy={otherSizesForPrintCopy}
                    onCopyPrintFromSize={handleCopyPrintFromSize}
                  />
                )}

                {editorTab === 'materials' && (
                  <MaterialsCard
                    selected={selected}
                    loadingLists={loadingLists}
                    allMaterials={allMaterials}
                    hasUserInteractedWithMaterialsRef={hasUserInteractedWithMaterialsRef}
                    updateSize={updateSize}
                    hasCommonMaterialsFeature={hasTypes}
                    useOwnMaterials={useOwnMaterials}
                    effectiveAllowedMaterialIds={effectiveAllowedMaterialIds}
                    updateEffectiveMaterials={updateEffectiveMaterials}
                    setUseOwnMaterials={setUseOwnMaterials}
                  />
                )}

                {editorTab === 'finishing' && (
                  <FinishingCard
                    selected={selected}
                    loadingLists={loadingLists}
                    services={services}
                    loadLists={loadLists}
                    updateSize={updateSize}
                    hasUserInteractedWithServicesRef={hasUserInteractedWithServicesRef}
                    hasCommonFinishingFeature={hasTypes}
                    useOwnFinishing={useOwnFinishing}
                    finishingRows={effectiveFinishing}
                    onFinishingChange={updateEffectiveFinishing}
                    setUseOwnFinishing={setUseOwnFinishing}
                  />
                )}

                {editorTab === 'design' && productId && selectedTypeId != null && (
                  <SubtypeDesignsCard
                    productId={productId}
                    typeId={Number(selectedTypeId)}
                    subtypeSizes={sizes}
                    pagesConfig={value.typeConfigs?.[String(selectedTypeId)]?.pages}
                  />
                )}
              </>
            )}
          </div>
        </div>
      )}

      <AddSizeModal
        isOpen={showAddSize}
        onClose={() => setShowAddSize(false)}
        newSize={newSize}
        setNewSize={setNewSize}
        onCommit={commitAddSize}
      />
      <CopySizesModal
        isOpen={showCopySizes}
        onClose={closeCopySizesModal}
        availableSourceTypes={availableSourceTypes}
        copyFromTypeId={copyFromTypeId}
        setCopyFromTypeId={setCopyFromTypeId}
        copySourceSizes={copySourceSizes}
        copySelectedSizeIds={copySelectedSizeIds}
        setCopySelectedSizeIds={setCopySelectedSizeIds}
        typeConfigs={value.typeConfigs}
        onCommit={commitCopySizes}
      />
    </div>
  )
}


