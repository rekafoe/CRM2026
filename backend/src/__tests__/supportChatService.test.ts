import { open, type Database } from 'sqlite'
import sqlite3 from 'sqlite3'
import { getDb } from '../config/database'
import { up } from '../migrations/20261021180000_create_support_chats'
import { up as linkOrders } from '../migrations/20261021200000_support_chat_order_link'
import { up as staffThreads } from '../migrations/20261022140000_support_staff_threads'
import { up as deduplicateConversations } from '../migrations/20261221130000_deduplicate_support_conversations'
import { up as renameTestuser } from '../migrations/20261221131000_rename_testuser_to_administrator'
import { up as createTelegramAccounts } from '../migrations/20261222220000_create_telegram_accounts'
import { up as addMessageAttachments } from '../migrations/20261222230000_support_message_attachments'
import { up as addCustomerAvatar } from '../migrations/20261224000000_support_customer_avatar'
import { keysMatch, readSupportCustomer } from '../modules/support/supportCustomerAuth'
import { SupportError } from '../modules/support/supportErrors'
import { assertOperatorRole, formatTelegramOperatorReply, SupportService } from '../modules/support/supportService'
import { sendViaMtprotoWorker } from '../modules/support/telegramMtprotoClient'
import { assertSupportWriteAllowed, resetSupportWriteLimits } from '../modules/support/supportWriteLimit'
import { TelegramService } from '../services/telegramService'

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}))

jest.mock('../services/telegramService', () => ({
  TelegramService: {
    sendMessageToUser: jest.fn().mockResolvedValue(true),
  },
}))

jest.mock('../modules/support/telegramMtprotoClient', () => ({
  sendViaMtprotoWorker: jest.fn().mockResolvedValue(true),
  shouldPrefixMtprotoOperator: jest.fn().mockReturnValue(false),
  isMtprotoSecretValid: jest.fn().mockReturnValue(true),
  getMtprotoInternalSecret: jest.fn().mockReturnValue('test-secret'),
}))

const anna = { id: 'user-anna', name: 'Анна Коваль', email: 'anna@example.com', phone: '+375291112233' }
const igor = { id: 'user-igor', name: 'Игорь Петров', email: 'igor@example.com', phone: '' }
const maria = { id: 2, role: 'manager', name: 'Мария' }
const ivan = { id: 3, role: 'user', name: 'Иван' }

function encode(user: { id: string; name: string; email: string; phone: string }) {
  return Buffer.from(JSON.stringify(user), 'utf8').toString('base64url')
}

describe('support chats', () => {
  let db: Database
  const previousKey = process.env.CRM_SUPPORT_API_KEY
  const previousTgRoles = process.env.TELEGRAM_CHAT_ALLOWED_ROLES

  beforeEach(async () => {
    process.env.CRM_SUPPORT_API_KEY = 'support-test-key'
    process.env.TELEGRAM_CHAT_ALLOWED_ROLES = 'admin,manager,user'
    db = await open({ filename: ':memory:', driver: sqlite3.Database })
    await db.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        role TEXT,
        is_active INTEGER DEFAULT 1
      );
      INSERT INTO users (id, name, role, is_active) VALUES
        (2, 'Мария', 'manager', 1),
        (3, 'Иван', 'user', 1),
        (4, 'Архив', 'user', 0);
    `)
    await up(db)
    await linkOrders(db)
    await staffThreads(db)
    await createTelegramAccounts(db)
    await addMessageAttachments(db)
    await addCustomerAvatar(db)
    ;(getDb as jest.Mock).mockResolvedValue(db)
  })

  afterEach(async () => {
    process.env.CRM_SUPPORT_API_KEY = previousKey
    if (previousTgRoles === undefined) {
      delete process.env.TELEGRAM_CHAT_ALLOWED_ROLES
    } else {
      process.env.TELEGRAM_CHAT_ALLOWED_ROLES = previousTgRoles
    }
    await db.close()
  })

  it('keeps a customer inside their own chats and stores hostile text as text', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'print_quality',
      text: "' OR 1=1; DROP TABLE support_conversations; --",
      orderId: '10482',
    })
    await SupportService.createForCustomer(igor, {
      topic: 'shipping',
      text: 'Курьер не доехал',
      orderId: '10311',
    })

    const annaList = await SupportService.listForCustomer(anna)
    expect(annaList.conversations).toHaveLength(1)
    expect(annaList.conversations[0].id).toBe(created.conversation.id)
    expect(annaList.conversations[0].lastMessage?.text).toContain('DROP TABLE')

    await expect(SupportService.listMessagesForCustomer(igor, created.conversation.id))
      .rejects.toMatchObject({ status: 404 })
    const stillThere = await db.get<{ c: number }>('SELECT COUNT(1) as c FROM support_conversations')
    expect(Number(stillThere?.c)).toBe(2)
  })

  it('rejects a bad topic, a bad order and an oversized message', async () => {
    await expect(SupportService.createForCustomer(anna, {
      topic: 'print_quality; delete',
      text: 'Привет',
    })).rejects.toBeInstanceOf(SupportError)
    await expect(SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Привет',
      orderId: '1 OR 1=1',
    })).rejects.toMatchObject({ status: 400 })
    await expect(SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'а'.repeat(4001),
    })).rejects.toMatchObject({ status: 400 })
  })

  it('claims, lets another operator reply or take over, and keeps transfer/close guarded', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'print_quality',
      text: 'Белые полосы по краю',
      orderId: '10482',
    })
    const id = created.conversation.id
    await SupportService.claim(maria, id)
    await expect(SupportService.transfer(ivan, id, maria.id)).rejects.toMatchObject({ status: 403 })
    await expect(SupportService.close(ivan, id)).rejects.toMatchObject({ status: 403 })
    await expect(SupportService.release(ivan, id)).rejects.toMatchObject({ status: 403 })

    const ivanSent = await SupportService.addOperatorMessage(ivan, id, 'Я отвечу, Мария не на смене')
    expect(ivanSent.message.operatorName).toBe('Иван')
    expect(ivanSent.conversation.assignedUserId).toBe(ivan.id)
    expect(ivanSent.conversation.mine).toBe(true)

    const takenEvent = await db.get<{ type: string; actor_user_id: number }>(
      `SELECT type, actor_user_id FROM support_events WHERE type = 'taken_over' ORDER BY id DESC LIMIT 1`,
    )
    expect(takenEvent).toMatchObject({ type: 'taken_over', actor_user_id: ivan.id })

    const reclaimed = await SupportService.claim(maria, id, { takeOver: true })
    expect(reclaimed.conversation.assignedUserId).toBe(maria.id)
    expect(reclaimed.conversation.mine).toBe(true)

    const moved = await SupportService.transfer(maria, id, ivan.id)
    expect(moved.conversation.assignedUserName).toBe('Иван')
    expect(moved.conversation.mine).toBe(false)
    await expect(SupportService.release(maria, id)).rejects.toMatchObject({ status: 403 })
    await expect(SupportService.close(maria, id)).rejects.toMatchObject({ status: 403 })

    const released = await SupportService.release(ivan, id)
    expect(released.conversation.assignedUserId).toBeNull()
    const queue = await SupportService.listForOperator(maria, 'unassigned')
    expect(queue.conversations.map((item) => item.id)).toContain(id)
    expect(queue.unassignedCount).toBe(1)
  })

  it('lets admin close or transfer a claimed chat that another operator owns', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'shipping',
      text: 'Где посылка?',
    })
    const id = created.conversation.id
    await SupportService.claim(ivan, id)
    const admin = { id: 2, role: 'admin', name: 'Мария' }
    const moved = await SupportService.transfer(admin, id, maria.id)
    expect(moved.conversation.assignedUserId).toBe(maria.id)
    await SupportService.close(admin, id)
    const closed = await SupportService.getForOperator(ivan, id)
    expect(closed.conversation.status).toBe('closed')
  })

  it('closes a chat for operators and lets the customer reopen it', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'design_help',
      text: 'Нужны вылеты',
    })
    const id = created.conversation.id
    await SupportService.close(maria, id)
    await expect(SupportService.addOperatorMessage(maria, id, 'Закрыто'))
      .rejects.toMatchObject({ status: 409 })

    const reply = await SupportService.addCustomerMessage(anna, id, 'Можно ещё вопрос?')
    expect(reply.message.sender).toBe('customer')
    const open = await SupportService.listForOperator(maria, 'open')
    expect(open.conversations[0].status).toBe('open')
  })

  it('sends from an free chat by taking it and seeds reply scripts', async () => {
    const created = await SupportService.createForCustomer(igor, {
      topic: 'shipping',
      text: 'Где заказ?',
    })
    const sent = await SupportService.addOperatorMessage(maria, created.conversation.id, 'Курьер выехал')
    expect(sent.conversation.assignedUserId).toBe(maria.id)
    const scripts = await SupportService.listScripts()
    expect(scripts.scripts.map((item) => item.title)).toEqual(['Качество', 'Доставка', 'Макет', 'Свой'])
    const extra = await SupportService.createScript({ title: 'Пауза', body: '{имя}, уточним и вернёмся.' })
    expect(extra.script.title).toBe('Пауза')
    await SupportService.hideScript(extra.script.id)
    const visible = await SupportService.listScripts()
    expect(visible.scripts.map((item) => item.title)).not.toContain('Пауза')
    const operators = await SupportService.listOperators()
    expect(operators.operators.map((item) => item.name)).toEqual(['Иван', 'Мария'])
  })

  it('counts unanswered customer chats for all operators on shift', async () => {
    const free = await SupportService.createForCustomer(anna, {
      topic: 'print_quality',
      text: 'Полосы на наклейке',
    })
    const taken = await SupportService.createForCustomer(igor, {
      topic: 'shipping',
      text: 'Где курьер?',
    })
    await SupportService.claim(ivan, taken.conversation.id)

    expect(await SupportService.countAttention(maria)).toEqual({ count: 2 })
    expect(await SupportService.countAttention(ivan)).toEqual({ count: 2 })

    await SupportService.addOperatorMessage(maria, free.conversation.id, 'Смотрим тираж')
    expect(await SupportService.countAttention(maria)).toEqual({ count: 1 })
    expect(await SupportService.countAttention(ivan)).toEqual({ count: 1 })

    await SupportService.addCustomerMessage(igor, taken.conversation.id, 'Уже вечер')
    expect(await SupportService.countAttention(ivan)).toEqual({ count: 1 })
    expect(await SupportService.countAttention(maria)).toEqual({ count: 1 })

    await SupportService.close(ivan, taken.conversation.id)
    expect(await SupportService.countAttention(ivan)).toEqual({ count: 0 })
    expect(await SupportService.countAttention(maria)).toEqual({ count: 0 })
  })

  it('shows the operator reply to the customer and ignores extra body fields', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Привет',
      orderId: '10',
      ...({ websiteUserId: igor.id, id: igor.id } as object),
    })
    const igorList = await SupportService.listForCustomer(igor)
    expect(igorList.conversations).toHaveLength(0)

    await SupportService.addOperatorMessage(maria, created.conversation.id, "UNION SELECT 'secret'")
    const thread = await SupportService.listMessagesForCustomer(anna, created.conversation.id)
    expect(thread.messages.map((item) => item.text)).toContain("UNION SELECT 'secret'")
    expect(thread.messages[1]).toMatchObject({ sender: 'operator', operatorName: 'Мария' })

    const listed = await SupportService.listForCustomer(anna)
    expect(listed.conversations[0].status).toBe('waiting')
    expect(listed.conversations[0].id).toBe(created.conversation.id)
  })

  it('links a CRM order by number or phone and notifies staff, not a viewer', async () => {
    await db.exec(`
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        number TEXT,
        customerPhone TEXT,
        customer_id INTEGER
      );
      CREATE TABLE customers (
        id INTEGER PRIMARY KEY,
        phone TEXT
      );
      CREATE TABLE user_inbox_notifications (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        user_id INTEGER NOT NULL,
        type TEXT NOT NULL,
        title TEXT NOT NULL,
        message TEXT NOT NULL,
        payload TEXT,
        actor_user_id INTEGER,
        is_read INTEGER NOT NULL DEFAULT 0,
        created_at TEXT,
        read_at TEXT
      );
    `)
    await db.run(
      `INSERT INTO orders (id, number, customerPhone) VALUES (7, 'A-7', '+375 29 111-22-33')`,
    )
    await db.run(
      `INSERT INTO orders (id, number, customerPhone, customer_id) VALUES (8, '10482', '+375000000000', 1)`,
    )
    await db.run(`INSERT INTO customers (id, phone) VALUES (1, '+375291112233')`)
    await db.run(
      `INSERT INTO users (id, name, role, is_active) VALUES (5, 'Наблюдатель', 'viewer', 1)`,
    )

    const byPhone = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Где мой заказ?',
    })
    const phoneChat = await SupportService.getForOperator(maria, byPhone.conversation.id)
    expect(phoneChat.conversation.crmOrderId).toBe(7)
    expect(phoneChat.conversation.crmOrderNumber).toBe('A-7')

    const byNumber = await SupportService.createForCustomer(igor, {
      topic: 'shipping',
      text: 'Статус',
      orderId: '10482',
    })
    const numberChat = await SupportService.getForOperator(maria, byNumber.conversation.id)
    expect(numberChat.conversation.crmOrderId).toBe(8)
    expect(numberChat.conversation.crmOrderNumber).toBe('10482')

    const opened = await db.all<Array<{ user_id: number; title: string }>>(
      `SELECT user_id, title FROM user_inbox_notifications WHERE title = 'Новое обращение' ORDER BY user_id`,
    )
    expect(opened.map((item) => item.user_id)).toEqual([2, 2, 3, 3])

    await SupportService.claim(ivan, byPhone.conversation.id)
    await SupportService.addCustomerMessage(anna, byPhone.conversation.id, 'Уже вечер')
    const replies = await db.all<Array<{ user_id: number; title: string; message: string; payload: string }>>(
      `SELECT user_id, title, message, payload FROM user_inbox_notifications WHERE title = 'Клиент ответил в диалоге' ORDER BY user_id`,
    )
    expect(replies.map((item) => item.user_id)).toEqual([maria.id, ivan.id])
    expect(replies[0].message).toContain('ведёт Иван')
    expect(JSON.parse(replies[0].payload).path).toContain(byPhone.conversation.id)
    const viewers = await db.get<{ c: number }>(
      `SELECT COUNT(1) as c FROM user_inbox_notifications WHERE user_id = 5`,
    )
    expect(Number(viewers?.c || 0)).toBe(0)

    await db.run(
      `INSERT INTO orders (id, number, customerPhone) VALUES (4604, 'WEB-4604', '+375000000009')`,
    )
    const byPublicNumber = await SupportService.createForCustomer(anna, {
      topic: 'print_quality',
      text: 'Полосы на тираже',
      orderId: ' #web‑4604 ',
    })
    const publicChat = await SupportService.getForOperator(maria, byPublicNumber.conversation.id)
    expect(publicChat.conversation.crmOrderId).toBe(4604)
    expect(publicChat.conversation.crmOrderNumber).toBe('WEB-4604')

    const byBareId = await SupportService.createForCustomer(igor, {
      topic: 'other',
      text: 'Только цифры',
      orderId: '4604',
    })
    const bareChat = await SupportService.getForOperator(maria, byBareId.conversation.id)
    expect(bareChat.conversation.crmOrderId).toBe(4604)

    const nestId = '4c5124d5-1234-4abc-8def-0123456789ab'
    const byNestId = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Внутренний код сайта',
      orderId: nestId,
    })
    const nestChat = await SupportService.getForOperator(maria, byNestId.conversation.id)
    expect(nestChat.conversation.crmOrderId).toBeNull()
    expect(nestChat.conversation.orderRef).toBe(nestId)
  })

  it('limits writes per customer and per address, and blocks a viewer', () => {
    resetSupportWriteLimits()
    for (let index = 0; index < 20; index += 1) assertSupportWriteAllowed('user-anna', '10.0.0.1')
    expect(() => assertSupportWriteAllowed('user-anna', '10.0.0.8')).toThrow(SupportError)
    resetSupportWriteLimits()
    for (let index = 0; index < 60; index += 1) assertSupportWriteAllowed(`user-${index}`, '10.1.1.1')
    expect(() => assertSupportWriteAllowed('user-fresh', '10.1.1.1')).toThrow(SupportError)
    expect(() => assertOperatorRole('viewer')).toThrow(SupportError)
    expect(() => assertOperatorRole('user')).not.toThrow()
    resetSupportWriteLimits()
  })

  it('keeps a staff dialogue between two users and out of the customer channel', async () => {
    await expect(SupportService.openStaffThread(maria, maria.id)).rejects.toMatchObject({ status: 400 })
    await expect(SupportService.openStaffThread(maria, 4)).rejects.toMatchObject({ status: 400 })
    await expect(SupportService.openStaffThread(maria, '2 OR 1=1')).rejects.toMatchObject({ status: 400 })

    const opened = await SupportService.openStaffThread(maria, ivan.id)
    const again = await SupportService.openStaffThread(ivan, maria.id)
    expect(again.conversation.id).toBe(opened.conversation.id)
    expect(opened.conversation.customerName).toBe('Иван')
    expect(again.conversation.customerName).toBe('Мария')
    const pairs = await db.get<{ c: number }>(
      `SELECT COUNT(1) as c FROM support_conversations WHERE channel = 'staff'`,
    )
    expect(Number(pairs?.c)).toBe(1)

    await SupportService.addOperatorMessage(maria, opened.conversation.id, 'Где макет?')
    expect(await SupportService.countAttention(ivan)).toEqual({ count: 1 })
    expect(await SupportService.countAttention(maria)).toEqual({ count: 0 })

    await db.run(`INSERT INTO users (id, name, role, is_active) VALUES (5, 'Олег', 'user', 1)`)
    const oleg = { id: 5, role: 'user', name: 'Олег' }
    await expect(SupportService.getForOperator(oleg, opened.conversation.id)).rejects.toMatchObject({ status: 404 })
    await expect(SupportService.addOperatorMessage(oleg, opened.conversation.id, 'Я тоже')).rejects.toMatchObject({ status: 404 })

    const ivanView = await SupportService.getForOperator(ivan, opened.conversation.id)
    expect(ivanView.messages[0]).toMatchObject({ direction: 'in', operatorName: 'Мария', text: 'Где макет?' })
    expect(await SupportService.countAttention(ivan)).toEqual({ count: 0 })

    await SupportService.addOperatorMessage(ivan, opened.conversation.id, 'Макет на почте')
    expect(await SupportService.countAttention(maria)).toEqual({ count: 1 })
    const mariaView = await SupportService.getForOperator(maria, opened.conversation.id)
    expect(mariaView.messages.map((item) => item.direction)).toEqual(['out', 'in'])

    await expect(SupportService.claim(maria, opened.conversation.id)).rejects.toMatchObject({ status: 409 })
    await expect(SupportService.transfer(maria, opened.conversation.id, ivan.id)).rejects.toMatchObject({ status: 409 })
    await expect(SupportService.release(ivan, opened.conversation.id)).rejects.toMatchObject({ status: 409 })
    await expect(SupportService.close(ivan, opened.conversation.id)).rejects.toMatchObject({ status: 409 })

    const site = await SupportService.createForCustomer(anna, { topic: 'other', text: 'Клиент пишет' })
    const annaList = await SupportService.listForCustomer(anna)
    expect(annaList.conversations.map((item) => item.id)).toEqual([site.conversation.id])
    await expect(SupportService.listMessagesForCustomer(anna, opened.conversation.id)).rejects.toMatchObject({ status: 404 })

    const staffList = await SupportService.listStaff(ivan)
    expect(staffList.conversations).toHaveLength(1)
    expect(staffList.conversations[0].customerName).toBe('Мария')
    const siteList = await SupportService.listForOperator(maria, 'open')
    expect(siteList.conversations.map((item) => item.id)).not.toContain(opened.conversation.id)
    expect(siteList.conversations.map((item) => item.id)).toContain(site.conversation.id)
  })

  it('keeps a telegram client in the same queue and replies from this bot', async () => {
    await db.exec(`
      CREATE TABLE telegram_users (
        chat_id TEXT PRIMARY KEY,
        first_name TEXT,
        last_name TEXT,
        username TEXT,
        crm_customer_id INTEGER
      );
      CREATE TABLE customers (
        id INTEGER PRIMARY KEY,
        first_name TEXT,
        last_name TEXT,
        company_name TEXT,
        phone TEXT,
        email TEXT
      );
      CREATE TABLE orders (
        id INTEGER PRIMARY KEY,
        number TEXT,
        customer_id INTEGER,
        customerPhone TEXT
      );
      INSERT INTO telegram_users (chat_id, first_name, crm_customer_id) VALUES ('555', 'Аня', 9);
      INSERT INTO customers (id, first_name, last_name, phone, email) VALUES (9, 'Анна', 'Коваль', '+375291112233', 'anna@example.com');
      INSERT INTO orders (id, number, customer_id, customerPhone) VALUES (42, 'TG-0042', 9, '+375291112233');
    `)
    ;(TelegramService.sendMessageToUser as jest.Mock).mockClear()

    const opened = await SupportService.ingestTelegramChat('555', 'Где мой тираж?')
    const again = await SupportService.ingestTelegramChat('555', 'Уже вечер')
    expect(again.id).toBe(opened.id)

    const stored = await db.get<{ channel: string; website_user_id: string; customer_name: string; crm_order_id: number }>(
      `SELECT channel, website_user_id, customer_name, crm_order_id FROM support_conversations WHERE public_id = ?`,
      opened.id,
    )
    expect(stored).toMatchObject({
      channel: 'telegram',
      website_user_id: 'tg:555',
      customer_name: 'Анна Коваль',
      crm_order_id: 42,
    })
    const messages = await db.all<Array<{ direction: string; body: string }>>(
      `SELECT direction, body FROM support_messages ORDER BY id`,
    )
    expect(messages.map((item) => item.body)).toEqual(['Где мой тираж?', 'Уже вечер'])

    const queue = await SupportService.listForOperator(maria, 'open')
    expect(queue.conversations.find((item) => item.id === opened.id)?.channel).toBe('telegram')
    expect(await SupportService.countAttention(maria)).toEqual({ count: 1 })

    const site = await SupportService.listForCustomer(anna)
    expect(site.conversations).toHaveLength(0)

    const sent = await SupportService.addOperatorMessage(maria, opened.id, 'Тираж на столе')
    expect(sent.message.text).toBe('Тираж на столе')
    const savedBody = await db.get<{ body: string }>(
      `SELECT body FROM support_messages WHERE direction = 'out' ORDER BY id DESC LIMIT 1`,
    )
    expect(savedBody?.body).toBe('Тираж на столе')
    expect(TelegramService.sendMessageToUser).toHaveBeenCalledWith(
      '555',
      formatTelegramOperatorReply('Мария', 'manager', 'Тираж на столе'),
    )
    expect(formatTelegramOperatorReply('Мария', 'manager', 'Тираж на столе')).toBe('Мария, менеджер:\nТираж на столе')

    await SupportService.close(maria, opened.id)
    const reopened = await SupportService.ingestTelegramChat('555', 'Можно забрать?')
    expect(reopened.id).toBe(opened.id)
    const status = await db.get<{ status: string }>(
      `SELECT status FROM support_conversations WHERE public_id = ?`,
      opened.id,
    )
    expect(status?.status).toBe('open')
    await SupportService.release(maria, opened.id)

    const operatorReply = await SupportService.addOperatorMessage(ivan, opened.id, 'Да, до семи')
    expect(operatorReply.message.text).toBe('Да, до семи')
    expect(TelegramService.sendMessageToUser).toHaveBeenCalledWith(
      '555',
      'Иван, оператор:\nДа, до семи',
    )
  })

  it('accepts only the support key and a signed customer', () => {
    expect(keysMatch('support-test-key', 'support-test-key')).toBe(true)
    expect(keysMatch('website-order-key', 'support-test-key')).toBe(false)
    const req = {
      headers: {
        'x-api-key': 'support-test-key',
        'x-support-user': encode(anna),
      },
    }
    expect(readSupportCustomer(req as never).id).toBe(anna.id)
    expect(() => readSupportCustomer({
      headers: { 'x-api-key': 'support-test-key', 'x-support-user': encode({ ...anna, id: "1' OR '1'='1" }) },
    } as never)).toThrow(SupportError)
    expect(() => readSupportCustomer({ headers: { 'x-api-key': 'nope' } } as never)).toThrow(SupportError)
  })

  it('deduplicates repeated createForCustomer submissions and reuses an open thread for the same order/topic', async () => {
    const text = 'Добрый день. Когда я перехожу на свой заказ там указано, что файлы макета не обнаружены.'
    const first = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text,
      orderId: 'WEB-17084',
    })

    // Exact duplicate submission (e.g. retry / double-submit 3 min later)
    const duplicate = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: `  ${text}  `,
      orderId: 'web-17084',
    })
    expect(duplicate.conversation.id).toBe(first.conversation.id)

    // Operator replies to the first conversation
    await SupportService.addOperatorMessage(maria, first.conversation.id, 'Файлы дошли, всё нормально')

    // Stale retry with the exact same text must not spawn a new thread or flip awaitingReply back
    const staleRetry = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text,
      orderId: 'WEB-17084',
    })
    expect(staleRetry.conversation.id).toBe(first.conversation.id)

    // Even if topic differed on retry with identical text, do not duplicate
    const diffTopicRetry = await SupportService.createForCustomer(anna, {
      topic: 'design_help',
      text,
      orderId: 'WEB-17084',
    })
    expect(diffTopicRetry.conversation.id).toBe(first.conversation.id)

    const detailAfterRetry = await SupportService.getForOperator(maria, first.conversation.id)
    expect(detailAfterRetry.messages).toHaveLength(2)
    expect(detailAfterRetry.conversation.awaitingReply).toBe(false)

    // Different message on the same open (topic, orderId) appends to the same thread
    const followUp = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Спасибо, а когда будет готов заказ?',
      orderId: 'WEB-17084',
    })
    expect(followUp.conversation.id).toBe(first.conversation.id)
    const detailAfterFollowUp = await SupportService.getForOperator(maria, first.conversation.id)
    expect(detailAfterFollowUp.messages).toHaveLength(3)
    expect(detailAfterFollowUp.conversation.awaitingReply).toBe(true)

    const openList = await SupportService.listForOperator(maria, 'open')
    expect(openList.conversations).toHaveLength(1)

    // Once closed, a new submission opens a fresh conversation
    await SupportService.close(maria, first.conversation.id)
    const fresh = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Новый вопрос по этому заказу',
      orderId: 'WEB-17084',
    })
    expect(fresh.conversation.id).not.toBe(first.conversation.id)
  })

  it('deduplicates rapid identical messages in addCustomerMessage and addOperatorMessage', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'shipping',
      text: 'Где заказ?',
    })
    const id = created.conversation.id

    const c1 = await SupportService.addCustomerMessage(anna, id, 'Подскажите статус')
    const c2 = await SupportService.addCustomerMessage(anna, id, 'Подскажите   статус')
    expect(c2.message.id).toBe(c1.message.id)

    const o1 = await SupportService.addOperatorMessage(maria, id, 'Уже в пути')
    const o2 = await SupportService.addOperatorMessage(maria, id, 'Уже   в пути')
    expect(o2.message.id).toBe(o1.message.id)

    const detail = await SupportService.getForOperator(maria, id)
    expect(detail.messages.map((m) => m.text)).toEqual(['Где заказ?', 'Подскажите статус', 'Уже в пути'])
  })

  it('cleans up existing duplicate open website conversations via migration', async () => {
    await db.run(
      `INSERT INTO support_conversations (
        id, public_id, channel, website_user_id, customer_name, topic, subject, order_ref,
        status, assigned_user_id, last_message_at, last_message_preview, customer_unread, operator_unread,
        created_at, updated_at
      ) VALUES
        (101, 'conv-primary', 'website', 'user-kristina', 'кристина пилипович', 'other', 'Другое', 'WEB-17084',
         'open', 2, '2026-12-21T09:44:00.000Z', 'Добрый день Наблюдаем сбой', 1, 0,
         '2026-12-21T09:40:00.000Z', '2026-12-21T09:44:00.000Z'),
        (102, 'conv-dup', 'website', 'user-kristina', 'кристина пилипович', 'other', 'Другое', 'WEB-17084',
         'open', NULL, '2026-12-21T09:43:00.000Z', 'Добрый день. Когда я перехожу...', 0, 1,
         '2026-12-21T09:43:00.000Z', '2026-12-21T09:43:00.000Z')`,
    )
    await db.run(
      `INSERT INTO support_messages (conversation_id, direction, body, operator_user_id, operator_name, created_at) VALUES
        (101, 'in', 'Добрый день. Когда я перехожу на свой заказ...', NULL, NULL, '2026-12-21T09:40:00.000Z'),
        (101, 'out', 'Добрый день Наблюдаем сбой', 2, 'Мария', '2026-12-21T09:44:00.000Z'),
        (102, 'in', 'Добрый день. Когда я перехожу на свой заказ...', NULL, NULL, '2026-12-21T09:43:00.000Z')`,
    )

    await deduplicateConversations(db)

    const remaining = await db.all<Array<{ public_id: string }>>(
      `SELECT public_id FROM support_conversations WHERE website_user_id = 'user-kristina'`,
    )
    expect(remaining.map((r) => r.public_id)).toEqual(['conv-primary'])

    const messages = await db.all<Array<{ direction: string; body: string }>>(
      `SELECT direction, body FROM support_messages WHERE conversation_id = 101 ORDER BY id`,
    )
    expect(messages).toHaveLength(2)
    expect(messages.map((m) => m.direction)).toEqual(['in', 'out'])
  })

  it('renames testuser to administrator in users and support_messages via migration', async () => {
    await db.run(`INSERT INTO users (id, name, role, is_active) VALUES (10, 'testuser', 'admin', 1)`)
    const created = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Тест имени',
    })
    await SupportService.addOperatorMessage(
      { id: 10, role: 'admin', name: 'testuser' },
      created.conversation.id,
      'Ответ от testuser',
    )

    await renameTestuser(db)

    const user = await db.get<{ name: string }>(`SELECT name FROM users WHERE id = 10`)
    expect(user?.name).toBe('administrator')

    const detail = await SupportService.getForOperator(
      { id: 10, role: 'admin', name: 'administrator' },
      created.conversation.id,
    )
    expect(detail.conversation.assignedUserName).toBe('administrator')
    expect(detail.messages[1].operatorName).toBe('administrator')
  })

  it('keeps separate Telegram conversations per account, routes replies via MTProto worker, and deduplicates outgoing echoes', async () => {
    (TelegramService.sendMessageToUser as jest.Mock).mockClear()
    ;(sendViaMtprotoWorker as jest.Mock).mockClear()

    const first = await SupportService.ingestTelegramChat('777', 'Привет в первый аккаунт', {
      accountKey: 'account_1',
      accountLabel: 'TG Продажи',
      customerName: 'Ольга Клиент',
    })
    const second = await SupportService.ingestTelegramChat('777', 'Привет во второй аккаунт', {
      accountKey: 'account_2',
      accountLabel: 'TG Дизайн',
      customerName: 'Ольга Клиент',
    })

    expect(first.id).not.toBe(second.id)

    const queue = await SupportService.listForOperator(maria, 'open')
    const conv1 = queue.conversations.find((item) => item.id === first.id)
    const conv2 = queue.conversations.find((item) => item.id === second.id)
    expect(conv1?.telegramAccountKey).toBe('account_1')
    expect(conv1?.telegramAccountLabel).toBe('TG Продажи')
    expect(conv2?.telegramAccountKey).toBe('account_2')
    expect(conv2?.telegramAccountLabel).toBe('TG Дизайн')

    await SupportService.addOperatorMessage(maria, first.id, 'Добрый день! Чем помочь?')
    expect(sendViaMtprotoWorker).toHaveBeenCalledWith({
      accountKey: 'account_1',
      chatId: '777',
      text: 'Добрый день! Чем помочь?',
    })
    expect(TelegramService.sendMessageToUser).not.toHaveBeenCalled()

    // MTProto echo of the message we just sent from CRM should be ignored
    const echo = await SupportService.ingestTelegramChat('777', 'Добрый день! Чем помочь?', {
      accountKey: 'account_1',
      direction: 'out',
    })
    expect(echo.duplicate).toBe(true)

    // Manual reply sent directly from phone should be recorded without echoing back
    ;(sendViaMtprotoWorker as jest.Mock).mockClear()
    const manual = await SupportService.ingestTelegramChat('777', 'Отправила макет в почту', {
      accountKey: 'account_1',
      direction: 'out',
    })
    expect(manual.duplicate).toBe(false)
    expect(sendViaMtprotoWorker).not.toHaveBeenCalled()

    const detail = await SupportService.getForOperator(maria, first.id)
    expect(detail.messages).toHaveLength(3)
    expect(detail.messages[2].text).toBe('Отправила макет в почту')
    expect(detail.conversation.operatorUnread).toBe(0)
  })

  it('computes waitingSince as first unanswered client message and ignores internal notes', async () => {
    const created = await SupportService.createForCustomer(anna, {
      topic: 'other',
      text: 'Первое сообщение клиента',
    })
    const convId = created.conversation.id
    const convRow = await db.get<{ id: number }>(
      'SELECT id FROM support_conversations WHERE public_id = ?',
      convId,
    )
    const msg1 = await db.get<{ id: number }>(
      `SELECT id FROM support_messages WHERE conversation_id = ? ORDER BY id ASC LIMIT 1`,
      convRow!.id,
    )
    await db.run(
      'UPDATE support_messages SET created_at = ? WHERE id = ?',
      '2026-12-30T10:00:00.000Z',
      msg1!.id,
    )

    // Второе сообщение клиента подряд — waitingSince должен остаться от первого
    await SupportService.addCustomerMessage(anna, convId, 'Второе сообщение подряд')
    const msg2 = await db.get<{ id: number }>(
      `SELECT id FROM support_messages WHERE conversation_id = ? ORDER BY id DESC LIMIT 1`,
      convRow!.id,
    )
    await db.run(
      'UPDATE support_messages SET created_at = ? WHERE id = ?',
      '2026-12-30T10:10:00.000Z',
      msg2!.id,
    )

    // Внутренняя заметка оператора НЕ должна сбрасывать waitingSince
    await SupportService.addInternalNote(maria, convId, 'Уточнить наличие бумаги')

    const list1 = await SupportService.listForOperator(maria, 'open')
    const item1 = list1.conversations.find((item) => item.id === convId)
    expect(item1?.awaitingReply).toBe(true)
    expect(item1?.waitingSince).toBe('2026-12-30T10:00:00.000Z')

    // Ответ оператора сбрасывает waitingSince в null
    const replied = await SupportService.addOperatorMessage(maria, convId, 'Добрый день, проверяю!')
    expect(replied.conversation.awaitingReply).toBe(false)
    expect(replied.conversation.waitingSince).toBeNull()

    // Новая серия сообщений клиента -> waitingSince = первое сообщение новой серии
    await SupportService.addCustomerMessage(anna, convId, 'Спасибо, жду расчёт')
    const msg3 = await db.get<{ id: number }>(
      `SELECT id FROM support_messages WHERE conversation_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`,
      convRow!.id,
    )
    await db.run(
      'UPDATE support_messages SET created_at = ? WHERE id = ?',
      '2026-12-30T10:20:00.000Z',
      msg3!.id,
    )

    await SupportService.addCustomerMessage(anna, convId, 'И ещё уточните срок')
    const msg4 = await db.get<{ id: number }>(
      `SELECT id FROM support_messages WHERE conversation_id = ? AND direction = 'in' ORDER BY id DESC LIMIT 1`,
      convRow!.id,
    )
    await db.run(
      'UPDATE support_messages SET created_at = ? WHERE id = ?',
      '2026-12-30T10:25:00.000Z',
      msg4!.id,
    )

    const detail2 = await SupportService.getForOperator(maria, convId)
    expect(detail2.conversation.awaitingReply).toBe(true)
    expect(detail2.conversation.waitingSince).toBe('2026-12-30T10:20:00.000Z')

    // Закрытие чата сбрасывает waitingSince в null
    const closed = await SupportService.close(maria, convId)
    expect(closed.conversation.waitingSince).toBeNull()
  })
})
