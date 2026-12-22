# tg-mtproto-worker (Railway)

Лёгкий MTProto-сервис для подключения **двух отдельных Telegram-аккаунтов** (без Telegram Premium) к разделу **Чаты** в `CRM2026`.

## Как это работает

- Воркер держит постоянные MTProto-сессии обоих аккаунтов (библиотека `telegram` / GramJS).
- Все входящие личные сообщения и исходящие (отправленные прямо с телефона) пересылаются в CRM:
  `POST /api/webhooks/telegram-mtproto/events`
- Ответы менеджера из CRM уходят через:
  `POST /send` (от имени того самого аккаунта).
- В `ChatsPage` чаты одного и того же клиента с разными аккаунтами **не склеиваются** и помечаются названием конкретного аккаунта (`TG Аккаунт 1`, `TG Аккаунт 2` и т.д.).

---

## Шаг 1. Получить `TG_API_ID` и `TG_API_HASH`

1. Откройте https://my.telegram.org и войдите под любым из аккаунтов.
2. Перейдите в **API development tools** и создайте приложение.
3. Скопируйте `api_id` и `api_hash`.

## Шаг 2. Получить `TG_SESSION_1` и `TG_SESSION_2` (один раз локально)

```bash
cd services/tg-mtproto-worker
npm install
npm run login   # для первого аккаунта -> скопируйте строку в TG_SESSION_1
npm run login   # для второго аккаунта -> скопируйте строку в TG_SESSION_2
```

> **Важно:** `StringSession` даёт полный доступ к аккаунту. Храните её только в **Railway Variables**, не коммитьте в git.

## Шаг 3. Создать сервис внутри того же проекта Railway

1. Откройте ваш проект Railway, где уже крутится `backend` CRM2026.
2. Нажмите **+ New → GitHub Repo** → выберите этот же репозиторий `rekafoe/CRM2026`.
3. В настройках нового сервиса:
   - **Service Name:** `tg-mtproto-worker`
   - **Root Directory:** `services/tg-mtproto-worker`
   - **Watch Paths:** `services/tg-mtproto-worker/**` *(чтобы деплои `backend/` и `frontend/` не перезапускали воркер)*
   - **Builder:** `Dockerfile` (подхватится автоматически)
   - **Replicas:** строго **`1`** (не масштабировать >1, иначе Telegram сбросит сессию!)
   - **Sleep / Serverless:** выключено (Always On)
   - Публичный домен **не нужен** (общение идёт по приватной сети Railway).

## Шаг 4. Настроить переменные окружения (Variables)

### Сгенерируйте общий секрет (одна длинная случайная строка):
```bash
openssl rand -hex 32
```

### В сервисе `tg-mtproto-worker`:
```env
PORT=3100
INTERNAL_SECRET=<общий секрет>
CRM_WEBHOOK_URL=http://<имя-backend-сервиса>.railway.internal:<PORT-backend>/api/webhooks/telegram-mtproto/events
TG_API_ID=<ваш api_id>
TG_API_HASH=<ваш api_hash>

TG_ACCOUNT_1_KEY=account_1
TG_ACCOUNT_1_LABEL=TG Аккаунт 1
TG_SESSION_1=<строка сессии 1>

TG_ACCOUNT_2_KEY=account_2
TG_ACCOUNT_2_LABEL=TG Аккаунт 2
TG_SESSION_2=<строка сессии 2>
```

### В сервисе `backend` (CRM2026):
```env
TG_MTPROTO_INTERNAL_SECRET=<тот же общий секрет>
TG_MTPROTO_WORKER_URL=http://tg-mtproto-worker.railway.internal:3100
# Необязательно: добавлять ли приписку "Имя, роль:" перед ответом менеджера
TG_MTPROTO_PREFIX_OPERATOR=false
```

> Названия `TG Аккаунт 1` / `TG Аккаунт 2` можно поменять на любые (например, `TG Продажи` / `TG Дизайн`).

## Проверка работы

В Railway откройте логи `tg-mtproto-worker` — должно появиться:
```
[account_1] Connected as @... (TG Аккаунт 1)
[account_2] Connected as @... (TG Аккаунт 2)
[worker] Listening on :3100 (accounts: 2/2)
```
После этого напишите тестовое сообщение на оба аккаунта — оба диалога появятся в CRM2026 в разделе **Чаты**.
