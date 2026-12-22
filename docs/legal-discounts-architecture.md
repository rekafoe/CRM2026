# Архитектура системы скидок для юридических лиц (CRM2026)

Документ фиксирует согласованную архитектуру: сначала **Фаза 0** (рефактор `price_types` и `allowed_price_types` как единого источника истины для тарифов, каналов и политик совместимости), затем **Фазы 1–4** (коммерческий слой скидок для юридических лиц).

---

## 1. Разделение ответственности

В исходной CRM в одном ключе `price_type` смешаны срочность (`urgent`, `promo`), канал (`online` ×0.825) и тариф (`special` ×0.55). Чтобы система скидок юрлиц не ломала витрину сайта и не плодила двойные скидки, разделяем ответственность:

| Слой | Отвечает за | Хранение и точка входа |
|---|---|---|
| **Тарифы / срочность (`price_types`)** | Производственный множитель, срок готовности (SLA), каналы видимости (`crm` / `website` / `mini_app`), ограничение B2B (`legal_only`), область применения множителя (`apply_target`), политика совместимости со скидками юрлиц (`legal_discount_policy`). | Таблица `price_types`, `PriceTypeRepository`, `PriceTypeService`, `PriceTypeResolver`. |
| **Скидки юрлиц (`LegalDiscountEngine`)** | Индивидуальные договоры, группы компаний (холдинги), накопительный оборот, объём заказа, спецпрайсы/исключения по категориям и продуктам, условные и акционные правила, режимы совмещения, ролевые лимиты и согласование. | Новые таблицы `legal_*`, `discount_*`, сервис `LegalDiscountEngine` (Фазы 1–4). |

Ключевое правило: **B2B-типы цен (`legal_only = 1`) физически не могут попасть** в публичную выдачу `printcore-website` и Telegram Mini App — даже если у продукта пустой `allowed_price_types`.

---

## 2. Единый инвариант сумм в CRM2026

Чтобы счета, акты, ТН-2, акт сверки, касса, отчёты, себестоимость и премии менеджеров продаж оставались согласованными, архитектура строится на **3 независимых слоях**:

1. **Базовая цена и тариф/срочность (`price_types`):**
   - `legal_discount_policy`: `'allowed'` (можно применять скидку юрлица) | `'best_of'` (берётся лучший вариант между тарифом и скидкой, например `online` ×0.825) | `'forbidden'` (скидка юрлица запрещена, например `urgent`, `promo`, `special`).
   - `apply_target`: `'print_only'` | `'full_item'`.
2. **Коммерческая скидка юрлица (`LegalDiscountEngine`):**
   - Индивидуальный договор/профиль юрлица или группы (холдинга) + ступенчатые шкалы суммы заказа (`order_amount`) и накопительного оборота (`cumulative_turnover`).
   - Совмещение: `max` (по умолчанию) | `cascade` | `exclusive`, с общим потолком (`legal_discount_max_percent = 25%` по умолчанию).
3. **Защита маржи (`Margin Guard` поверх `earningsDirectCost.ts`):**
   - `minAllowedPrice = directCost * (1 + minMarkupPercent / 100)`, дефолт `legal_discount_min_markup_percent = 30%`.
   - Режим реакции (`legal_discount_margin_mode`): `clamp` (по умолчанию — подрезает скидку до минимальной маржи) | `require_approval` (подрезает до минимальной маржи и помечает `requiresApproval`) | `warn_only` (применяет скидку, но выставляет `marginWarning`).

Правила хранения и инварианты:

1. **Позиционное применение (`items.params` и `items.price`):**
   - Исходная цена из калькулятора хранится в `items.params.baseTotalCost` и `items.params.baseUnitPrice`.
   - Автоматическая скидка юрлица применяется **строго на уровне позиций** (метаданные в `items.params.legalDiscount`, итоговая сумма строки в `items.params.storedTotalCost`, **и** обновление `items.price = round4(finalTotalCost / quantity)` для полной согласованности с `orderCostSheet.ts`).
2. **Уровень заказа (`orders`):**
   - Для авто-скидок юрлиц `orders.discount_percent` **остаётся `0`** (зарезервирован под ручную скидку/наценку на весь заказ), чтобы в смешанных заказах (например, `standard` + `urgent` + макет) не искажать ТН-2 (`tnDocumentRows.ts` отбрасывает макеты и применяет `orders.discount_percent` к оставшимся товарам).
   - Полная расшифровка расчёта хранится в `orders.discount_breakdown_json`.
   - Ручная скидка/наценка (`orders.discount_source = 'manual' | 'approved_override'` или `orders.discount_percent < 0`) не перезаписывается авто-скидками.
3. **Накопительный оборот (защита от злоупотреблений):**
   - Дефолтный период: `calendar_quarter` с удержанием уровня (`hold_previous_period = 1`): `effectiveTurnover = max(previousPeriodTurnover, currentPeriodTurnover)`. Клиент не теряет уровень в начале квартала, но мгновенно получает повышение при переходе через следующий порог.
   - Дефолтная база оборота: `completed_or_paid` (статус `Выполнен`/`Завершён`, либо подтверждённая оплата / запись в `customer_legal_payments`). Фиктивные неоплаченные заказы не накручивают порог.
4. **Замок скидки (`orders.discount_locked`):**
   - После выпуска документа в `issued_documents` (`invoice | act | tn | contract`) или перехода заказа в `Выполнен` (`3`) / `Завершён` (`6`) скидка замораживается (`discount_locked = 1`).
   - Снятие замка доступно только администратору с обязательным указанием причины (`order_activity_events`).
5. **Неизменность предоплаты (`discountPrepaymentUpdate.ts`):**
   - Смена или пересчёт скидки никогда не переписывает `prepaymentAmount` и `prepaymentUpdatedAt`.
6. **Безопасный выкат:**
   - Стартовые шаблоны шкал в БД создаются неактивными (`is_active = 0`, `is_default = 0`), чтобы деплой не раздавал скидки автоматически до включения администратором.
7. **Взаимодействие с системой бонусов клиентов (`fb097f9a`):**
   - В `computeOrderAmounts` ([orderAmounts.ts](file:///Users/rekafoeshml/CRM2026/backend/src/utils/orderAmounts.ts)) процентная скидка (`orders.discount_percent`) рассчитывается **до** вычета бонусов (`orders.bonus_spent`): `afterDiscount = subtotal - discountAmount`, `totalAmount = max(0, afterDiscount - bonusSpent)`.
   - Для юридических лиц (`customer.type === 'legal'`) по умолчанию бонусная программа (`customerBonusService.ts`: начисление 2%, лимит 100 BYN, списание до 50%) **не суммируется** со скидками юрлиц (`allow_bonuses = 0`), чтобы исключить двойную скидку.
   - При наличии списанных бонусов на заказе авто-скидка юрлица пропускается (`bonus_spent_present`).

---

## 3. Фаза 0 — Рефактор `price_types` и `allowed_price_types`

### 3.1. Расширение таблицы `price_types`

Миграция `20261222110000_extend_price_types_for_channels_and_discounts.ts` добавляет колонки (идемпотентно, через `PRAGMA table_info(price_types)`):

| Колонка | Тип | Назначение |
|---|---|---|
| `show_in_crm` | `INTEGER NOT NULL DEFAULT 1` | Показывать в калькуляторе CRM |
| `show_on_website` | `INTEGER NOT NULL DEFAULT 1` | Отдавать в `GET /api/products/:id/schema?compact=1` для сайта |
| `show_in_miniapp` | `INTEGER NOT NULL DEFAULT 1` | Отдавать для Telegram Mini App (`channel=mini_app`) |
| `legal_only` | `INTEGER NOT NULL DEFAULT 0` | Доступно только для юрлиц (скрывается на сайте/Mini App и для физлиц в CRM) |
| `apply_target` | `TEXT NOT NULL DEFAULT 'print_only'` | Область множителя: `'print_only'` (как сейчас: печать + печать обложки) или `'full_item'` (вся позиция) |
| `legal_discount_policy` | `TEXT NOT NULL DEFAULT 'allowed'` | Совместимость со скидками юрлиц: `'allowed'` \| `'forbidden'` \| `'best_of'` |
| `is_urgent` | `INTEGER NOT NULL DEFAULT 0` | Признак срочного тарифа |
| `sla_crm_hours` | `REAL` | Срок готовности для CRM в часах |
| `sla_website_hours` | `REAL` | Срок готовности для сайта в часах |
| `sla_label_crm` | `TEXT` | Подпись срока для CRM |
| `sla_label_website` | `TEXT` | Подпись срока для сайта |
| `color` | `TEXT` | Цвет бейджа/статуса в UI |

Дефолты для существующих 5 записей:

| `key` | `legal_discount_policy` | `apply_target` | `is_urgent` | `sla_crm_hours` / подпись | `sla_website_hours` / подпись | `color` |
|---|---|---|---|---|---|---|
| `standard` | `allowed` | `print_only` | `0` | `24` / `24 часа` | `3` / `1–3 часа` | `#1976d2` |
| `online` | `best_of` | `print_only` | `0` | `24` / `24 часа` | `48` / `48 часов` | `#4caf50` |
| `urgent` | `forbidden` | `print_only` | `1` | `3` / `1–3 часа` | `3` / `1–3 часа` | `#ff9800` |
| `promo` | `forbidden` | `print_only` | `0` | `48` / `48 часов` | `48` / `48 часов` | `#9c27b0` |
| `special` | `forbidden` | `print_only` | `0` | `120` / `4–5 дней` | `48` / `48 часов` | `#795548` |

### 3.2. `PriceTypeResolver` (единая логика фильтрации)

- `isPriceTypeVisibleForContext(pt, { channel, customerType, includeLegalOnly })`:
  - `pt.isActive` должен быть `true`.
  - `website`: `pt.showOnWebsite && (!pt.legalOnly || (includeLegalOnly && customerType === 'legal'))`.
  - `mini_app`: `pt.showInMiniapp && (!pt.legalOnly || (includeLegalOnly && customerType === 'legal'))`.
  - `crm`: `pt.showInCrm && (!pt.legalOnly || customerType === 'legal' || includeLegalOnly)`.
- `resolveAllowedPriceTypeKeys({ catalog, productAllowed, subtypeAllowed, channel, customerType, includeLegalOnly })`:
  - Начинает с видимых ключей каталога (`sortOrder`).
  - Если `productAllowed` не пуст — пересекает с видимыми ключами каталога, сохраняя порядок `productAllowed`.
  - Если `subtypeAllowed` не пуст — пересекает результат с `subtypeAllowed`.
  - Если оба пусты — возвращает только видимые для канала ключи каталога.
- `filterSimplifiedPriceTypesForChannel(...)` фильтрует `typeConfigs[*].allowed_price_types` для compact-схемы.

### 3.3. Обратная совместимость API

- `GET /api/products/:id/schema?compact=1`:
  - `constraints.allowed_price_types` остаётся массивом строк (уже отфильтрованным по каналу).
  - `price_type_info[key]` сохраняет `{ name, description? }` и опционально добавляет `slaLabel`, `isUrgent`.
  - Опциональный query-параметр `channel=mini_app` переключает фильтрацию с `website` на `mini_app`.
- `GET /api/pricing/price-types`:
  - Поддерживает query-параметры `active`, `channel` (`crm | website | mini_app`), `customerType` (`individual | legal`), `includeLegalOnly`.
- `POST /api/pricing/price-types` и `PUT /api/pricing/price-types/:id`:
  - Принимают и `camelCase`, и `snake_case` поля. Валидируют `key`, `multiplier > 0`, `applyTarget`, `legalDiscountPolicy`.
- `SimplifiedPricingService`:
  - Использует `PriceTypeService.getPricingPolicy(priceTypeKey)`.
  - Для `apply_target === 'print_only'` сохраняется прежняя формула (множитель только на печать и печать обложки).
  - Для `apply_target === 'full_item'` множитель применяется к `subtotal` всей позиции до проверки `directCostFloor`.
- `orderReadySla.ts`:
  - Сохраняет синхронный контракт с fallback-мапами и добавляет `PriceTypeSlaOverride` + `buildSlaOverrideFromPriceTypes(priceTypes)` для динамических SLA из БД.

### 3.4. Фронтенд CRM (чистка хардкода)

- Общий кэширующий хук `usePriceTypes` (`frontend/src/hooks/usePriceTypes.ts`) + `invalidatePriceTypesCache()`.
- Типы `priceType: string` / `urgency?: string` вместо жёсткого union `'standard' | 'urgent' | 'online' | 'promo' | 'special'`.
- `utils/time.ts`, `AdvancedSettingsSection.tsx`, `AllowedPriceTypesSection.tsx`, `SubtypeAllowedPriceTypesField.tsx`, `MultiPageStructureCard.tsx` читают метаданные, подписи сроков и множители из справочника `price_types`.
- В `PriceTypesTab.tsx` добавлено управление каналами видимости, `legalOnly`, `legalDiscountPolicy`, `applyTarget`, `isUrgent`, SLA-подписями и цветом; исправлена отдельная карточка создания нового типа цены.

---

## 4. Фазы 1–4 — Целевой слой системы скидок юрлиц

### 4.1. Модель данных

1. **Группы компаний (холдинги):**
   - `legal_customer_groups`: `id`, `name`, `notes`, `aggregate_turnover` (`0/1`), `created_at`, `updated_at`.
   - `customers.legal_group_id` → `legal_customer_groups(id)`.
2. **Индивидуальные условия / договоры юрлиц:**
   - `legal_discount_profiles` (привязка к `customer_id` или `legal_group_id`): `contract_number`, `contract_date`, `valid_from`, `valid_to`, `status` (`draft | active | suspended | expired`), `base_discount_percent`, `price_type_key`, `turnover_scale_id`, `order_amount_scale_id`, `prepayment_discount_percent`, `stacking_mode` (`max | cascade | exclusive`), `max_total_discount_percent`, `exclude_urgent`, `exclude_design`.
   - `legal_contract_price_rules` (спецпрайсы и исключения): `profile_id`, `scope_type` (`category | product | product_subtype | service`), `scope_id`, `subtype_key`, `rule_kind` (`percent_discount | fixed_unit_price | price_type_override | exclude`), `value`, `min_quantity`, `max_quantity`, `stackable`.
3. **Ступенчатые шкалы:**
   - `legal_discount_scales`: `id`, `name`, `scale_type` (`order_amount | cumulative_turnover`), `period_kind` (`calendar_month | rolling_30d | rolling_90d | quarter | year | all_time`), `turnover_basis` (`non_cancelled_orders | completed_orders | paid_orders`), `is_default`, `is_active`, `valid_from`, `valid_to`.
   - `legal_discount_scale_tiers`: `id`, `scale_id`, `min_threshold`, `max_threshold`, `discount_percent`, `label`.
4. **Условные и акционные правила:**
   - `legal_promo_rules`: `id`, `name`, `code`, `rule_type` (`prepayment | promo_period | item_volume | first_legal_order`), `discount_percent`, `priority`, `stacking_mode` (`max | cascade | additive_on_top | exclusive`), `conditions_json`, `valid_from`, `valid_to`, `max_uses`, `uses_count`, `is_active`.
5. **Лимиты по ролям и согласование:**
   - `discount_role_limits`: `target_type` (`role | user`), `target_key`, `max_manual_discount_percent`, `max_total_discount_percent`, `can_approve`, `can_unlock_order_discount`.
   - `discount_approval_requests`: `id`, `order_id`, `customer_id`, `requested_by_user_id`, `approver_user_id`, `current_discount_percent`, `auto_discount_percent`, `requested_discount_percent`, `order_subtotal`, `estimated_discount_amount`, `reason`, `status` (`pending | approved | rejected | cancelled | expired`), `decision_comment`, `decided_at`, `expires_at`, `created_at`.
6. **Расширение `orders` и аудит:**
   - `orders`: `discount_source` (`none | auto_legal | manual | approved_override`), `discount_locked` (`0 | 1`), `discount_breakdown_json`.
   - `legal_discount_audit_log`: `entity_type`, `entity_id`, `action`, `old_json`, `new_json`, `user_id`, `reason`, `created_at`. Плюс дублирование событий скидки заказа в `order_activity_events`.

### 4.2. Логика расчёта (`LegalDiscountEngine`)

1. Проверка применимости: `customer.type === 'legal'`, `is_internal = 0`, `is_cancelled = 0`, `discount_locked = 0`, `discount_percent >= 0`.
2. Фильтрация позиций и спецпрайсов: исключение позиций с `exclude`, тарифов с `legal_discount_policy === 'forbidden'` (из `price_types`!), макетов (`isDesignOnlyItem`) при `exclude_design = 1`; учёт `best_of` (например, `online`). Применение позиционных спецпрайсов и акций `item_volume`.
3. Сбор заказных кандидатов: договор юрлица (или группы), накопительный оборот за период, ступень по сумме заказа, акции (`prepayment`, `promo_period`, `first_legal_order`).
4. Совмещение (`stacking_mode`):
   - `max` (по умолчанию): берётся максимальный кандидат + `additive_on_top` в пределах потолка.
   - `cascade`: последовательное применение $d_{\text{итог}} = 1 - \prod_k (1 - d_k)$.
   - `exclusive`: активный договор отключает общие шкалы и акции.
5. Ограничение потолком `min(profile.max_total_discount_percent, global_max_discount_percent)`.
6. Контроль лимитов: ручная скидка в пределах `discount_role_limits` применяется сразу; выше лимита — создаётся заявка в `discount_approval_requests` с уведомлением согласующих через `UserInboxNotificationService` (и опционально Telegram).

### 4.3. Поэтапная дорожная карта

- **Фаза 1 (ядро и шкалы):** миграции групп, профилей и шкал, `LegalDiscountEngine`, автоприменение при привязке юрлица / изменении позиций / оплате, замок скидки, тесты.
- **Фаза 2 (спецпрайсы и акции):** `legal_contract_price_rules`, `legal_promo_rules`, политика `price_types.legal_discount_policy` (`allowed` / `forbidden` / `best_of`), аудит.
- **Фаза 3 (лимиты и согласование):** `discount_role_limits`, `discount_approval_requests`, проверка прав в `PUT /api/orders/:id/discount`, уведомления в `UserInboxNotificationService`.
- **Фаза 4 (UI):** вкладка «Скидки и условия» в карточке юрлица, расшифровка и запрос согласования в заказе, раздел «Скидки юрлиц» и очередь согласований в админ-панели.
