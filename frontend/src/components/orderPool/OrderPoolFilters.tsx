import React from 'react';
import { AppIcon } from '../ui/AppIcon';
import {
  FilterAction,
  FilterState,
  OrderPoolFilterCounts,
  hasActivePoolFilters,
} from './orderPoolUtils';

interface OrderPoolFiltersProps {
  filters: FilterState;
  dispatchFilters: React.Dispatch<FilterAction>;
  searchLoading: boolean;
  counts?: OrderPoolFilterCounts;
  searchInputRef?: React.RefObject<HTMLInputElement>;
  onSearchSubmit?: () => void;
  searchHint?: string | null;
}

function Chip({
  active,
  onClick,
  title,
  children,
  count,
  warm,
}: {
  active: boolean;
  onClick: () => void;
  title?: string;
  children: React.ReactNode;
  count?: number;
  warm?: boolean;
}) {
  const cls = [
    'pool-chip',
    active ? 'is-active' : '',
    warm && !active && (count ?? 0) > 0 ? 'pool-chip--warm' : '',
  ]
    .filter(Boolean)
    .join(' ');
  return (
    <button
      type="button"
      className={cls}
      aria-pressed={active}
      title={title}
      onClick={onClick}
    >
      <span>{children}</span>
      {typeof count === 'number' ? <span className="pool-chip__count">{count}</span> : null}
    </button>
  );
}

export const OrderPoolFilters: React.FC<OrderPoolFiltersProps> = ({
  filters,
  dispatchFilters,
  searchLoading,
  counts,
  searchInputRef,
  onSearchSubmit,
  searchHint,
}) => {
  const hasSearchText = filters.searchInput.length > 0;
  const showReset = hasActivePoolFilters(filters);

  const handleClearSearch = () => {
    dispatchFilters({ type: 'setSearchInput', value: '' });
    dispatchFilters({ type: 'setSearchTerm', value: '' });
  };

  return (
    <div className="filters">
      <div className={`order-pool-search ${searchLoading ? 'order-pool-search--loading' : ''}`}>
        <span className="order-pool-search__icon" aria-hidden="true">
          <AppIcon name="search" size="xs" />
        </span>
        <input
          ref={searchInputRef}
          type="text"
          placeholder="Номер, клиент, телефон, УНП, товар…"
          value={filters.searchInput}
          onChange={(e) => dispatchFilters({ type: 'setSearchInput', value: e.target.value })}
          onKeyDown={(e) => {
            if (e.key === 'Enter') {
              e.preventDefault();
              onSearchSubmit?.();
            } else if (e.key === 'Escape' && hasSearchText) {
              e.preventDefault();
              handleClearSearch();
            }
          }}
        />
        {searchLoading ? (
          <span className="order-pool-search__loader" aria-label="Идёт поиск">
            <span />
            <span />
            <span />
          </span>
        ) : hasSearchText ? (
          <button
            type="button"
            className="order-pool-search__clear"
            aria-label="Очистить поиск"
            title="Очистить (Esc)"
            onClick={handleClearSearch}
          >
            <AppIcon name="x" size="xs" />
          </button>
        ) : (
          <kbd className="order-pool-search__kbd" title="Нажмите / чтобы перейти к поиску">
            /
          </kbd>
        )}
      </div>

      {searchHint ? <div className="order-pool-search-hint-inline">{searchHint}</div> : null}

      <div className="filters-quick" role="group" aria-label="Быстрые фильтры">
        <Chip
          active={filters.assigned === 'not_assigned'}
          warm
          onClick={() =>
            dispatchFilters({
              type: 'setAssigned',
              value: filters.assigned === 'not_assigned' ? 'all' : 'not_assigned',
            })
          }
          title="Без ответственного"
          count={counts?.notAssigned}
        >
          Свободные
        </Chip>
        <Chip
          active={filters.assigned === 'mine'}
          onClick={() =>
            dispatchFilters({
              type: 'setAssigned',
              value: filters.assigned === 'mine' ? 'all' : 'mine',
            })
          }
          title="Заказы, где вы ответственный"
          count={counts?.mine}
        >
          Мои
        </Chip>
        <Chip
          active={filters.quickFilter === 'debt'}
          onClick={() =>
            dispatchFilters({
              type: 'setQuickFilter',
              value: filters.quickFilter === 'debt' ? null : 'debt',
            })
          }
          title="Только с долгом"
          count={counts?.debt}
        >
          С долгом
        </Chip>
        <Chip
          active={filters.quickFilter === 'awaiting_payment'}
          onClick={() =>
            dispatchFilters({
              type: 'setQuickFilter',
              value: filters.quickFilter === 'awaiting_payment' ? null : 'awaiting_payment',
            })
          }
          title="BePaid ожидает оплату"
          count={counts?.awaitingPayment}
        >
          Ждут BePaid
        </Chip>
        <Chip
          active={filters.assigned === 'assigned'}
          onClick={() =>
            dispatchFilters({
              type: 'setAssigned',
              value: filters.assigned === 'assigned' ? 'all' : 'assigned',
            })
          }
          count={counts?.assigned}
        >
          Назначенные
        </Chip>
        <Chip
          active={filters.quickFilter === 'prepay'}
          onClick={() =>
            dispatchFilters({
              type: 'setQuickFilter',
              value: filters.quickFilter === 'prepay' ? null : 'prepay',
            })
          }
          count={counts?.prepay}
        >
          Предоплата
        </Chip>
        <Chip
          active={filters.cancelled === 'cancelled'}
          onClick={() =>
            dispatchFilters({
              type: 'setCancelled',
              value: filters.cancelled === 'cancelled' ? 'not_cancelled' : 'cancelled',
            })
          }
          count={counts?.cancelled}
        >
          Отменённые
        </Chip>
        {showReset ? (
          <button
            type="button"
            className="pool-filter-reset"
            onClick={() => dispatchFilters({ type: 'resetFilters' })}
          >
            Сбросить
          </button>
        ) : null}
      </div>

      <div className="filters-secondary">
        <select
          value={filters.source}
          onChange={(e) =>
            dispatchFilters({ type: 'setSource', value: e.target.value as FilterState['source'] })
          }
          aria-label="Источник заказа"
        >
          <option value="website">Онлайн (сайт)</option>
          <option value="all">Все источники</option>
          <option value="crm">CRM</option>
          <option value="telegram">Telegram</option>
          <option value="mini_app">Mini App</option>
        </select>
        <select
          value={filters.sortBy}
          onChange={(e) =>
            dispatchFilters({ type: 'setSortBy', value: e.target.value as FilterState['sortBy'] })
          }
          aria-label="Сортировка"
        >
          <option value="created_at">По дате</option>
          <option value="number">По номеру</option>
          <option value="totalAmount">По сумме</option>
        </select>
        <button
          type="button"
          className="lg-btn filters-secondary__sort-dir"
          onClick={() => dispatchFilters({ type: 'toggleSortDirection' })}
          title="Направление сортировки"
          aria-label="Направление сортировки"
        >
          {filters.sortDirection === 'asc' ? '↑' : '↓'}
        </button>
      </div>
    </div>
  );
};
