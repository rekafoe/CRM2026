import {
  PriceTypeDTO,
  CreatePriceTypeDTO,
  UpdatePriceTypeDTO,
  PriceTypeListFilter,
  PriceTypeApplyTarget,
  PriceTypeLegalDiscountPolicy,
} from '../dtos/priceType.dto';
import {
  PriceTypeRepository,
  defaultLegalDiscountPolicyForKey,
} from '../repositories/priceTypeRepository';

export interface PriceTypePricingPolicy {
  key: string;
  multiplier: number;
  applyTarget: PriceTypeApplyTarget;
  legalDiscountPolicy: PriceTypeLegalDiscountPolicy;
  isUrgent: boolean;
}

export class PriceTypeService {
  static list(activeOnly = false): Promise<PriceTypeDTO[]> {
    return PriceTypeRepository.list(activeOnly);
  }

  static listFiltered(filter: PriceTypeListFilter): Promise<PriceTypeDTO[]> {
    return PriceTypeRepository.list(filter);
  }

  static getById(id: number): Promise<PriceTypeDTO | null> {
    return PriceTypeRepository.getById(id);
  }

  static getByKey(key: string): Promise<PriceTypeDTO | null> {
    return PriceTypeRepository.getByKey(key);
  }

  static create(payload: CreatePriceTypeDTO): Promise<PriceTypeDTO> {
    return PriceTypeRepository.create(payload);
  }

  static update(id: number, payload: UpdatePriceTypeDTO): Promise<PriceTypeDTO | null> {
    return PriceTypeRepository.update(id, payload);
  }

  static delete(id: number): Promise<boolean> {
    return PriceTypeRepository.delete(id);
  }

  /**
   * Полная ценовая политика типа цены для калькулятора и слоя скидок юрлиц.
   * Безопасный fallback при отсутствии записи или таблицы в минимальной тестовой БД.
   */
  static async getPricingPolicy(key: string): Promise<PriceTypePricingPolicy> {
    const normalizedKey = String(key ?? '').trim().toLowerCase() || 'standard';
    try {
      const pt = await PriceTypeRepository.getByKey(normalizedKey);
      if (!pt) {
        return {
          key: normalizedKey,
          multiplier: 1,
          applyTarget: 'print_only',
          legalDiscountPolicy: defaultLegalDiscountPolicyForKey(normalizedKey),
          isUrgent: normalizedKey === 'urgent',
        };
      }
      return {
        key: pt.key,
        multiplier: pt.multiplier,
        applyTarget: pt.applyTarget,
        legalDiscountPolicy: pt.legalDiscountPolicy,
        isUrgent: pt.isUrgent,
      };
    } catch {
      return {
        key: normalizedKey,
        multiplier: 1,
        applyTarget: 'print_only',
        legalDiscountPolicy: defaultLegalDiscountPolicyForKey(normalizedKey),
        isUrgent: normalizedKey === 'urgent',
      };
    }
  }

  /** Множитель по ключу (для расчётов). Fallback 1 если не найден. */
  static async getMultiplier(key: string): Promise<number> {
    const policy = await this.getPricingPolicy(key);
    return policy.multiplier;
  }
}
