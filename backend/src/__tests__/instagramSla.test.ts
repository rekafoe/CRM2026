import { open, type Database } from 'sqlite'
import sqlite3 from 'sqlite3'
import { getDb } from '../config/database'
import { up as createInstagramTables } from '../migrations/20261218010000_create_instagram_messages'
import { InstagramService } from '../modules/instagram/instagramService'

jest.mock('../config/database', () => ({
  getDb: jest.fn(),
}))

describe('InstagramService SLA waitingSince', () => {
  let db: Database

  beforeEach(async () => {
    db = await open({ filename: ':memory:', driver: sqlite3.Database })
    await db.exec(`
      CREATE TABLE users (
        id INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      );
      INSERT INTO users (id, name) VALUES (1, 'Администратор');
    `)
    await createInstagramTables(db)
    ;(getDb as jest.Mock).mockResolvedValue(db)
  })

  afterEach(async () => {
    await db.close()
  })

  it('tracks first unanswered incoming message, resets on outgoing reply and archive', async () => {
    const first = await InstagramService.simulateIncomingMessage({
      igUserId: 'test_sla_user',
      username: 'sla_user',
      fullName: 'SLA Клиент',
      text: 'Здравствуйте!',
    })
    const convId = first.conversation.id
    await db.run('UPDATE instagram_messages SET created_at = ? WHERE id = ?', '2026-12-30T10:00:00.000Z', first.message.id)

    const second = await InstagramService.simulateIncomingMessage({
      igUserId: 'test_sla_user',
      username: 'sla_user',
      fullName: 'SLA Клиент',
      text: 'Сколько стоят 100 визиток?',
    })
    await db.run('UPDATE instagram_messages SET created_at = ? WHERE id = ?', '2026-12-30T10:12:00.000Z', second.message.id)

    const list1 = await InstagramService.listConversations({ status: 'open' })
    const item1 = list1.conversations.find((c) => c.id === convId)
    expect(item1?.awaitingReply).toBe(true)
    expect(item1?.waitingSince).toBe('2026-12-30T10:00:00.000Z')

    const detail1 = await InstagramService.getConversationDetail(convId)
    expect(detail1.conversation.awaitingReply).toBe(true)
    expect(detail1.conversation.waitingSince).toBe('2026-12-30T10:00:00.000Z')

    // Имитируем исходящий ответ оператора
    await db.run(
      `INSERT INTO instagram_messages (
        conversation_id, ig_message_id, direction, sender_id, sender_name,
        message_type, text, is_echo, sent_by_user_id, created_at
      ) VALUES (?, 'out_1', 'out', '1', 'Администратор', 'text', 'Отвечаю!', 0, 1, '2026-12-30T10:15:00.000Z')`,
      convId,
    )
    const detailAfterReply = await InstagramService.getConversationDetail(convId)
    expect(detailAfterReply.conversation.awaitingReply).toBe(false)
    expect(detailAfterReply.conversation.waitingSince).toBeNull()

    // Новое входящее сообщение клиента -> отсчёт начинается с него
    const third = await InstagramService.simulateIncomingMessage({
      igUserId: 'test_sla_user',
      username: 'sla_user',
      fullName: 'SLA Клиент',
      text: 'А можно срочно?',
    })
    await db.run('UPDATE instagram_messages SET created_at = ? WHERE id = ?', '2026-12-30T10:20:00.000Z', third.message.id)
    const fourth = await InstagramService.simulateIncomingMessage({
      igUserId: 'test_sla_user',
      username: 'sla_user',
      fullName: 'SLA Клиент',
      text: 'Нужно к вечеру.',
    })
    await db.run('UPDATE instagram_messages SET created_at = ? WHERE id = ?', '2026-12-30T10:25:00.000Z', fourth.message.id)

    const detail2 = await InstagramService.getConversationDetail(convId)
    expect(detail2.conversation.awaitingReply).toBe(true)
    expect(detail2.conversation.waitingSince).toBe('2026-12-30T10:20:00.000Z')

    // В архиве SLA не считается
    const archived = await InstagramService.setConversationStatus(convId, 'archived')
    expect(archived.awaitingReply).toBe(false)
    expect(archived.waitingSince).toBeNull()
  })
})
