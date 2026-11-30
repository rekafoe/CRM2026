import { open, type Database } from 'sqlite'
import sqlite3 from 'sqlite3'
import { getDb } from '../config/database'
import { getMiniappLayoutReadiness } from '../services/miniappLayoutReadiness'

jest.mock('../config/database', () => ({ getDb: jest.fn() }))
const mockedGetDb = getDb as jest.MockedFunction<typeof getDb>

describe('Mini App layout readiness', () => {
  let db: Database
  beforeEach(async () => {
    db = await open({ filename: ':memory:', driver: sqlite3.Database })
    await db.exec(`
      CREATE TABLE items (id INTEGER PRIMARY KEY, orderId INTEGER, params TEXT);
      CREATE TABLE order_files (id INTEGER PRIMARY KEY, orderId INTEGER, orderItemId INTEGER);
      INSERT INTO items (id, orderId, params) VALUES
        (1, 10, '{"editorDraftToken":"editor-owned"}'),
        (2, 10, '{}'),
        (3, 10, '{}');
      INSERT INTO order_files (orderId, orderItemId) VALUES (10, 2);
    `)
    mockedGetDb.mockResolvedValue(db)
  })
  afterEach(async () => { await db.close() })

  it('counts uploaded and editor layouts as a union of item ids', async () => {
    await expect(getMiniappLayoutReadiness(10)).resolves.toEqual({ itemCount: 3, readyItemCount: 2 })
    await db.run('INSERT INTO order_files (orderId, orderItemId) VALUES (10, 1)')
    await expect(getMiniappLayoutReadiness(10)).resolves.toEqual({ itemCount: 3, readyItemCount: 2 })
    await db.run('INSERT INTO order_files (orderId, orderItemId) VALUES (10, 3)')
    await expect(getMiniappLayoutReadiness(10)).resolves.toEqual({ itemCount: 3, readyItemCount: 3 })
  })
})
