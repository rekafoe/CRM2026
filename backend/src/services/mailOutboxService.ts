import { randomBytes } from 'crypto';
import { getDb } from '../config/database';
import { isMailOpenTrackingEnabled } from '../config/mail';
import { getPublicApiBaseUrl } from './customerEmailMarketingService';
import { isValidEmailAddress } from '../utils/isValidEmail';

export type MailJobType = 'transactional' | 'marketing';
export type MailJobStatus = 'pending' | 'sending' | 'sent' | 'failed';

export interface EnqueueMailInput {
  to: string;
  subject: string;
  html?: string;
  text?: string;
  jobType?: MailJobType;
  idempotencyKey?: string;
  payload?: Record<string, unknown>;
  maxAttempts?: number;
  /** Для отчёта/фильтра: заказ CRM (уведомления о статусе) */
  contextOrderId?: number | null;
  /** ISO-время, раньше которого воркер письмо не забирает. Пусто — сразу. */
  nextAttemptAt?: string | null;
}

/**
 * Поставить письмо в очередь. При дубликате idempotency_key — вернёт существующий id.
 */
export async function enqueueMail(input: EnqueueMailInput): Promise<{ id: number; duplicate?: boolean }> {
  const to = String(input.to || '').trim();
  if (!isValidEmailAddress(to)) {
    throw new Error('Invalid recipient email address');
  }

  const db = await getDb();
  const payloadJson = input.payload ? JSON.stringify(input.payload) : null;
  const maxAttempts = input.maxAttempts ?? 5;
  const jobType = input.jobType ?? 'transactional';

  if (input.idempotencyKey) {
    const existing = await db.get<{ id: number }>(
      'SELECT id FROM mail_jobs WHERE idempotency_key = ?',
      input.idempotencyKey
    );
    if (existing) {
      return { id: existing.id, duplicate: true };
    }
  }

  const ctx =
    input.contextOrderId != null && Number.isFinite(Number(input.contextOrderId))
      ? Number(input.contextOrderId)
      : null;

  let bodyHtml = input.html ?? null;
  let openToken: string | null = null;
  if (jobType === 'marketing' && isMailOpenTrackingEnabled() && bodyHtml) {
    const base = getPublicApiBaseUrl();
    if (base) {
      openToken = randomBytes(20).toString('hex');
      const safeBase = base.replace(/\/$/, '');
      const pixelUrl = `${safeBase}/api/mail/track/open/${openToken}`;
      bodyHtml = `${bodyHtml}\n<!-- open --><img src="${pixelUrl}" width="1" height="1" alt="" style="display:none;overflow:hidden" />`;
    }
  }

  try {
    const r = await db.run(
      `INSERT INTO mail_jobs (
        job_type, to_email, subject, body_html, body_text, status,
        idempotency_key, max_attempts, payload_json, next_attempt_at, context_order_id, open_token
      ) VALUES (?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
      jobType,
      to,
      input.subject,
      bodyHtml,
      input.text ?? null,
      input.idempotencyKey ?? null,
      maxAttempts,
      payloadJson,
      input.nextAttemptAt ?? null,
      ctx,
      openToken
    );
    return { id: r.lastID ?? 0 };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    if (input.idempotencyKey && msg.includes('UNIQUE')) {
      const row = await db.get<{ id: number }>(
        'SELECT id FROM mail_jobs WHERE idempotency_key = ?',
        input.idempotencyKey
      );
      if (row) return { id: row.id, duplicate: true };
    }
    throw e;
  }
}

export { processMailOutboxBatch, processOneMailJob } from './mailOutboxProcess';

export async function getMailOutboxStats(): Promise<{
  pending: number;
  failed: number;
  sent24h: number;
}> {
  const db = await getDb();
  const p = await db.get<{ c: number }>("SELECT COUNT(1) as c FROM mail_jobs WHERE status = 'pending'");
  const f = await db.get<{ c: number }>("SELECT COUNT(1) as c FROM mail_jobs WHERE status = 'failed'");
  const s = await db.get<{ c: number }>(
    `SELECT COUNT(1) as c FROM mail_jobs WHERE status = 'sent'
     AND created_at >= datetime('now', '-1 day')`
  );
  return {
    pending: Number(p?.c ?? 0),
    failed: Number(f?.c ?? 0),
    sent24h: Number(s?.c ?? 0),
  };
}

export interface MailJobListRow {
  id: number;
  to_email: string;
  subject: string;
  status: string;
  attempts: number;
  max_attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  job_type: string;
  context_order_id: number | null;
  order_number: string | null;
  created_at: string;
  updated_at: string;
  first_opened_at: string | null;
  bounce_noted_at: string | null;
}

export interface ListMailJobsFilter {
  orderId?: number;
  status?: MailJobStatus;
  jobType?: MailJobType;
  q?: string;
  limit?: number;
  offset?: number;
}

/**
 * Ручная отметка bounce по id задания (webhook/почта админа позже).
 */
export async function noteMailJobBounce(jobId: number): Promise<{ ok: true } | { ok: false; error: 'not_found' }> {
  const id = Number(jobId);
  if (!Number.isFinite(id) || id < 1) {
    return { ok: false, error: 'not_found' };
  }
  const db = await getDb();
  const r = await db.run(
    `UPDATE mail_jobs
     SET bounce_noted_at = datetime('now'), updated_at = datetime('now')
     WHERE id = ?`,
    [id]
  );
  const changes = (r as { changes?: number })?.changes ?? 0;
  if (changes < 1) return { ok: false, error: 'not_found' };
  return { ok: true };
}

/**
 * Повторно поставить упавшее письмо (status='failed') в очередь.
 */
export async function retryMailJob(
  jobId: number
): Promise<{ ok: true } | { ok: false; error: 'not_found' | 'invalid_status' }> {
  const id = Number(jobId);
  if (!Number.isFinite(id) || id < 1) {
    return { ok: false, error: 'not_found' };
  }
  const db = await getDb();
  const row = await db.get<{ id: number; status: string }>(
    'SELECT id, status FROM mail_jobs WHERE id = ?',
    [id]
  );
  if (!row) return { ok: false, error: 'not_found' };
  if (row.status !== 'failed') return { ok: false, error: 'invalid_status' };

  await db.run(
    `UPDATE mail_jobs
     SET status = 'pending',
         attempts = 0,
         next_attempt_at = NULL,
         last_error = NULL,
         updated_at = datetime('now')
     WHERE id = ?`,
    [id]
  );
  return { ok: true };
}

/**
 * Журнал исходящих писем очереди mail_jobs с фильтрами.
 */
export async function listMailJobs(
  filter: ListMailJobsFilter = {}
): Promise<{ jobs: MailJobListRow[]; total: number }> {
  const db = await getDb();
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (filter.orderId != null && Number.isFinite(filter.orderId)) {
    conditions.push('mj.context_order_id = ?');
    params.push(Number(filter.orderId));
  }
  if (filter.status) {
    conditions.push('mj.status = ?');
    params.push(filter.status);
  }
  if (filter.jobType) {
    conditions.push('mj.job_type = ?');
    params.push(filter.jobType);
  }
  const q = typeof filter.q === 'string' ? filter.q.trim() : '';
  if (q) {
    const like = `%${q}%`;
    conditions.push(
      '(mj.to_email LIKE ? OR mj.subject LIKE ? OR COALESCE(mj.last_error, \'\') LIKE ? OR COALESCE(o.number, \'\') LIKE ?)'
    );
    params.push(like, like, like, like);
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  const lim = Math.min(200, Math.max(1, Number(filter.limit) || 50));
  const off = Math.max(0, Number(filter.offset) || 0);

  const countRow = await db.get<{ c: number }>(
    `SELECT COUNT(1) as c
     FROM mail_jobs mj
     LEFT JOIN orders o ON o.id = mj.context_order_id
     ${whereSql}`,
    ...params
  );

  const rows = (await db.all(
    `SELECT mj.id, mj.to_email, mj.subject, mj.status, mj.attempts, mj.max_attempts,
            mj.next_attempt_at, mj.last_error, mj.job_type, mj.context_order_id,
            o.number as order_number, mj.created_at, mj.updated_at,
            mj.first_opened_at, mj.bounce_noted_at
     FROM mail_jobs mj
     LEFT JOIN orders o ON o.id = mj.context_order_id
     ${whereSql}
     ORDER BY mj.id DESC
     LIMIT ? OFFSET ?`,
    ...params,
    lim,
    off
  )) as MailJobListRow[];

  return {
    jobs: Array.isArray(rows) ? rows : [],
    total: Number(countRow?.c ?? 0),
  };
}

/**
 * Письма в очереди, связанные с заказом (context_order_id).
 */
export async function listMailJobsForOrder(
  orderId: number,
  limit: number = 30
): Promise<MailJobListRow[]> {
  const { jobs } = await listMailJobs({ orderId, limit: Math.min(100, Math.max(1, limit)) });
  return jobs;
}
