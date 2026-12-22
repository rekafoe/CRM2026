import { useCallback, useEffect, useMemo, useState } from 'react';
import { getPriceTypes, onPriceTypesMutated, type PriceTypeQueryFilter } from '../services/pricing';
import type { PriceType } from '../types/pricing';

interface CacheEntry {
  data: PriceType[];
  fetchedAt: number;
}

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<PriceType[]>>();

function buildCacheKey(activeOnly: boolean, filters?: PriceTypeQueryFilter): string {
  return [
    activeOnly ? '1' : '0',
    filters?.channel ?? '',
    filters?.customerType ?? '',
    filters?.includeLegalOnly ? '1' : '0',
  ].join('|');
}

export function invalidatePriceTypesCache(): void {
  cache.clear();
  inFlight.clear();
}

onPriceTypesMutated(() => {
  invalidatePriceTypesCache();
});

async function fetchPriceTypesCached(
  activeOnly: boolean,
  filters?: PriceTypeQueryFilter,
  force = false
): Promise<PriceType[]> {
  const key = buildCacheKey(activeOnly, filters);
  const now = Date.now();
  if (!force) {
    const entry = cache.get(key);
    if (entry && now - entry.fetchedAt < CACHE_TTL_MS) {
      return entry.data;
    }
    const existing = inFlight.get(key);
    if (existing) return existing;
  }

  const promise = getPriceTypes(activeOnly, filters)
    .then((list) => {
      cache.set(key, { data: list, fetchedAt: Date.now() });
      inFlight.delete(key);
      return list;
    })
    .catch((err) => {
      inFlight.delete(key);
      throw err;
    });
  inFlight.set(key, promise);
  return promise;
}

export interface UsePriceTypesOptions extends PriceTypeQueryFilter {
  activeOnly?: boolean;
}

export function usePriceTypes(options: UsePriceTypesOptions = {}) {
  const activeOnly = options.activeOnly ?? true;
  const channel = options.channel;
  const customerType = options.customerType;
  const includeLegalOnly = options.includeLegalOnly;

  const cacheKey = buildCacheKey(activeOnly, { channel, customerType, includeLegalOnly });
  const initialCached = cache.get(cacheKey);

  const [priceTypes, setPriceTypes] = useState<PriceType[]>(initialCached?.data ?? []);
  const [loading, setLoading] = useState<boolean>(!initialCached);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(
    async (force = false) => {
      try {
        setLoading(true);
        setError(null);
        const list = await fetchPriceTypesCached(
          activeOnly,
          { channel, customerType, includeLegalOnly },
          force
        );
        setPriceTypes(list);
      } catch (e: any) {
        setError(e?.message || 'Не удалось загрузить типы цен');
      } finally {
        setLoading(false);
      }
    },
    [activeOnly, channel, customerType, includeLegalOnly]
  );

  useEffect(() => {
    let cancelled = false;
    fetchPriceTypesCached(activeOnly, { channel, customerType, includeLegalOnly })
      .then((list) => {
        if (!cancelled) {
          setPriceTypes(list);
          setLoading(false);
        }
      })
      .catch((e: any) => {
        if (!cancelled) {
          setError(e?.message || 'Не удалось загрузить типы цен');
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeOnly, channel, customerType, includeLegalOnly]);

  const byKey = useMemo(() => {
    const map = new Map<string, PriceType>();
    for (const pt of priceTypes) map.set(pt.key, pt);
    return map;
  }, [priceTypes]);

  const reload = useCallback(() => load(true), [load]);

  return { priceTypes, byKey, loading, error, reload };
}
