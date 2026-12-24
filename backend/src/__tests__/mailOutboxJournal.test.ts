import { open, type Database } from 'sqlite';
import sqlite3 from 'sqlite3';
import { listMailJobs, listMailJobsForOrder, retryMailJob } from '../services/mailOutboxService';

let testDb: Database;

jest.mock('../config/database', () => ({
  getDb: async () => testDb,
}));

async function setupDb(): Promise<Database> {
  const db = await open({ filename: ':memory:', driver: sqlite3.Database });
  await db.exec(`
    CREATE TABLE orders (
      id INTEGER PRIMARY KEY,
      number TEXT
    );
    CREATE TABLE mail_jobs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job_type TEXT NOT NULL DEFAULT 'transactional',
      to_email TEXT NOT NULL,
      subject TEXT NOT NULL,
      body_html TEXT,
      body_text TEXT,
      status TEXT NOT NULL DEFAULT 'pending',
      idempotency_key TEXT UNIQUE,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 5,
      next_attempt_at TEXT,
      last_error TEXT,
      payload_json TEXT,
      context_order_id INTEGER,
      first_opened_at TEXT,
      bounce_noted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);
  await db.run(`INSERT INTO orders (id, number) VALUES (10, 'ORD-2026-0010')`);
  await db.run(
    `INSERT INTO mail_jobs (job_type, to_email, subject, status, attempts, max_attempts, last_error, context_order_id)
     VALUES
       ('transactional', 'alice@example.com', 'Заказ готов', 'sent', 1, 5, NULL, 10),
       ('transactional', 'bob@example.com', 'Счёт по заказу', 'failed', 5, 5, '[EAUTH 535] Invalid login', 10),
       ('marketing', 'promo@example.com', 'Акция месяца', 'pending', 0, 5, NULL, NULL)`
  );
  return db;
}

describe('mailOutboxService journal & retry', () => {
  beforeEach(async () => {
    testDb = await setupDb();
  });

  afterEach(async () => {
    await testDb.close();
  });

  it('lists all jobs with order_number and total', async () => {
    const res = await listMailJobs({ limit: 10, offset: 0 });
    expect(res.total).toBe(3);
    expect(res.jobs.map((j) => j.id)).toEqual([3, 2, 1]);
    expect(res.jobs[1].order_number).toBe('ORD-2026-0010');
    expect(res.jobs[1].last_error).toBe('[EAUTH 535] Invalid login');
    expect(res.jobs[0].order_number).toBeNull();
  });

  it('filters by status, jobType, and search query', async () => {
    const failed = await listMailJobs({ status: 'failed' });
    expect(failed.total).toBe(1);
    expect(failed.jobs[0].to_email).toBe('bob@example.com');

    const marketing = await listMailJobs({ jobType: 'marketing' });
    expect(marketing.total).toBe(1);
    expect(marketing.jobs[0].to_email).toBe('promo@example.com');

    const byError = await listMailJobs({ q: 'EAUTH' });
    expect(byError.total).toBe(1);
    expect(byError.jobs[0].id).toBe(2);

    const byOrderNumber = await listMailJobs({ q: 'ORD-2026-0010' });
    expect(byOrderNumber.total).toBe(2);
  });

  it('keeps listMailJobsForOrder backward-compatible', async () => {
    const jobs = await listMailJobsForOrder(10, 10);
    expect(jobs).toHaveLength(2);
    expect(jobs.every((j) => j.context_order_id === 10)).toBe(true);
  });

  it('retries only failed jobs and clears error/attempts', async () => {
    const notFound = await retryMailJob(999);
    expect(notFound).toEqual({ ok: false, error: 'not_found' });

    const invalid = await retryMailJob(1);
    expect(invalid).toEqual({ ok: false, error: 'invalid_status' });

    const retried = await retryMailJob(2);
    expect(retried).toEqual({ ok: true });

    const updated = await listMailJobs({ orderId: 10, status: 'pending' });
    expect(updated.total).toBe(1);
    expect(updated.jobs[0].id).toBe(2);
    expect(updated.jobs[0].attempts).toBe(0);
    expect(updated.jobs[0].last_error).toBeNull();
  });
});
