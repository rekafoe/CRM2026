import React, { useCallback, useEffect, useState } from 'react';
import { useToast } from '../Toast';
import { fetchMailJobs, postMailJobRetry } from '../../api/mailApi';
import type { MailJobListRow, MailJobsQueryParams } from '../../api/mailApi';

const PAGE_SIZE = 25;

const STATUS_LABELS: Record<string, string> = {
  sent: 'Отправлено',
  failed: 'Ошибка',
  pending: 'Ожидает',
  sending: 'Отправляется',
};

const TYPE_LABELS: Record<string, string> = {
  transactional: 'Заказ / системное',
  marketing: 'Рассылка',
};

function formatDateTime(raw: string | null | undefined): string {
  if (!raw) return '—';
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const date = new Date(normalized);
  if (Number.isNaN(date.getTime())) return raw;
  return date.toLocaleString('ru-RU', {
    day: '2-digit',
    month: '2-digit',
    year: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  });
}

interface MailOutboxJournalProps {
  refreshKey?: number;
  onJobRetried?: () => void;
}

export const MailOutboxJournal: React.FC<MailOutboxJournalProps> = ({
  refreshKey = 0,
  onJobRetried,
}) => {
  const { addToast } = useToast();
  const [jobs, setJobs] = useState<MailJobListRow[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [status, setStatus] = useState<NonNullable<MailJobsQueryParams['status']>>('');
  const [jobType, setJobType] = useState<NonNullable<MailJobsQueryParams['jobType']>>('');
  const [searchInput, setSearchInput] = useState('');
  const [appliedQuery, setAppliedQuery] = useState('');
  const [offset, setOffset] = useState(0);
  const [retryingId, setRetryingId] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadJobs = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const data = await fetchMailJobs({
        status,
        jobType,
        q: appliedQuery,
        limit: PAGE_SIZE,
        offset,
      });
      setJobs(data.jobs);
      setTotal(data.total);
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Не удалось загрузить журнал отправок');
    } finally {
      setLoading(false);
    }
  }, [status, jobType, appliedQuery, offset]);

  useEffect(() => {
    void loadJobs();
  }, [loadJobs, refreshKey]);

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    setOffset(0);
    setAppliedQuery(searchInput.trim());
  };

  const handleRetry = async (job: MailJobListRow) => {
    setRetryingId(job.id);
    try {
      await postMailJobRetry(job.id);
      addToast({
        type: 'success',
        title: 'Письмо в очереди',
        message: `Задание #${job.id} (${job.to_email}) поставлено на повторную отправку.`,
      });
      await loadJobs();
      onJobRetried?.();
    } catch (e) {
      addToast({
        type: 'error',
        title: 'Не удалось повторить',
        message: e instanceof Error ? e.message : 'Ошибка при повторной постановке в очередь',
      });
    } finally {
      setRetryingId(null);
    }
  };

  const fromRow = total === 0 ? 0 : offset + 1;
  const toRow = Math.min(total, offset + jobs.length);
  const hasPrev = offset > 0;
  const hasNext = offset + PAGE_SIZE < total;

  return (
    <div className="settings-section">
      <h4>Журнал отправок SMTP</h4>
      <p className="client-notify-hint">
        История очереди <code>mail_jobs</code>: получатель, тема, связанный заказ, попытки и текст ошибки SMTP.
      </p>

      <form className="client-notify-journal-filters" onSubmit={handleSearchSubmit}>
        <select
          className="client-notify-input client-notify-select"
          value={status}
          onChange={(e) => {
            setOffset(0);
            setStatus(e.target.value as NonNullable<MailJobsQueryParams['status']>);
          }}
        >
          <option value="">Все статусы</option>
          <option value="failed">Ошибка</option>
          <option value="pending">Ожидает</option>
          <option value="sending">Отправляется</option>
          <option value="sent">Отправлено</option>
        </select>

        <select
          className="client-notify-input client-notify-select"
          value={jobType}
          onChange={(e) => {
            setOffset(0);
            setJobType(e.target.value as NonNullable<MailJobsQueryParams['jobType']>);
          }}
        >
          <option value="">Все типы</option>
          <option value="transactional">Заказ / системное</option>
          <option value="marketing">Рассылка</option>
        </select>

        <input
          type="text"
          className="client-notify-input client-notify-journal-search"
          value={searchInput}
          onChange={(e) => setSearchInput(e.target.value)}
          placeholder="Email, тема, номер заказа или ошибка…"
        />

        <button type="submit" className="lg-btn">
          Найти
        </button>
        <button
          type="button"
          className="lg-btn"
          onClick={() => void loadJobs()}
          disabled={loading}
        >
          {loading ? 'Обновление…' : 'Обновить'}
        </button>
      </form>

      {error && <p className="client-notify-errmsg">{error}</p>}

      <div className="client-notify-table-wrap">
        <table className="client-notify-table client-notify-journal-table">
          <thead>
            <tr>
              <th>ID / Время</th>
              <th>Статус</th>
              <th>Тип</th>
              <th>Заказ</th>
              <th>Получатель</th>
              <th>Тема</th>
              <th>Попытки</th>
              <th>Причина / ошибка</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {loading && jobs.length === 0 ? (
              <tr>
                <td colSpan={9} className="client-notify-muted">
                  Загрузка журнала…
                </td>
              </tr>
            ) : jobs.length === 0 ? (
              <tr>
                <td colSpan={9} className="client-notify-muted">
                  Записей по выбранным фильтрам нет
                </td>
              </tr>
            ) : (
              jobs.map((job) => {
                const statusClass = `client-notify-status client-notify-status--${job.status}`;
                const orderLabel = job.order_number
                  ? job.order_number
                  : job.context_order_id != null
                    ? `#${job.context_order_id}`
                    : '—';
                const attemptsLabel =
                  job.max_attempts != null ? `${job.attempts}/${job.max_attempts}` : String(job.attempts);

                return (
                  <tr key={job.id}>
                    <td className="client-notify-nowrap">
                      <div className="client-notify-job-id">#{job.id}</div>
                      <div className="client-notify-meta">{formatDateTime(job.updated_at || job.created_at)}</div>
                    </td>
                    <td className="client-notify-nowrap">
                      <span className={statusClass}>{STATUS_LABELS[job.status] || job.status}</span>
                    </td>
                    <td className="client-notify-nowrap">{TYPE_LABELS[job.job_type] || job.job_type}</td>
                    <td className="client-notify-nowrap">{orderLabel}</td>
                    <td className="client-notify-break">{job.to_email}</td>
                    <td className="client-notify-subject">{job.subject || '—'}</td>
                    <td className="client-notify-nowrap">{attemptsLabel}</td>
                    <td className="client-notify-error-cell">
                      {job.last_error ? (
                        <span className="client-notify-bad" title={job.last_error}>
                          {job.last_error}
                        </span>
                      ) : job.bounce_noted_at ? (
                        <span className="client-notify-bad">
                          Bounce отмечен {formatDateTime(job.bounce_noted_at)}
                        </span>
                      ) : job.status === 'pending' && job.next_attempt_at ? (
                        <span className="client-notify-meta">
                          Повтор: {formatDateTime(job.next_attempt_at)}
                        </span>
                      ) : (
                        <span className="client-notify-muted-inline">—</span>
                      )}
                    </td>
                    <td className="client-notify-nowrap">
                      {job.status === 'failed' && (
                        <button
                          type="button"
                          className="lg-btn"
                          disabled={retryingId === job.id}
                          onClick={() => void handleRetry(job)}
                        >
                          {retryingId === job.id ? '…' : 'Повторить'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="client-notify-journal-footer">
        <span className="client-notify-meta">
          {total === 0 ? 'Всего: 0' : `Показано ${fromRow}–${toRow} из ${total}`}
        </span>
        <div className="client-notify-journal-pager">
          <button
            type="button"
            className="lg-btn"
            disabled={!hasPrev || loading}
            onClick={() => setOffset((prev) => Math.max(0, prev - PAGE_SIZE))}
          >
            Назад
          </button>
          <button
            type="button"
            className="lg-btn"
            disabled={!hasNext || loading}
            onClick={() => setOffset((prev) => prev + PAGE_SIZE)}
          >
            Вперёд
          </button>
        </div>
      </div>
    </div>
  );
};
