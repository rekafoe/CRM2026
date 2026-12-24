import { apiClient } from './client';

export interface MailConfigResponse {
  configured: boolean;
  host?: string;
  port?: number;
  from?: string;
  workerEnabled?: boolean;
  outboxIntervalMs?: number;
}

export interface MailStatsResponse {
  pending: number;
  failed: number;
  sent24h: number;
}

export interface MailDiagnosticStep {
  ok: boolean;
  ms: number;
  error?: string;
  code?: string;
  address?: string;
  family?: number;
}

export interface MailDiagnosticsResponse {
  configured: boolean;
  host: string;
  port: number;
  secure: boolean;
  family?: 4 | 6;
  timeoutMs: number;
  dns: MailDiagnosticStep;
  tcp: MailDiagnosticStep | null;
  smtp: MailDiagnosticStep | null;
}

export interface OrderEmailRuleRow {
  id: number;
  to_status_id: number;
  email_template_id: number;
  is_active: number;
  status_name: string | null;
  template_slug: string | null;
}

export interface EmailTemplateRow {
  id: number;
  slug: string;
  name: string;
  subject_template: string;
  body_html_template: string;
  body_text_template: string | null;
  is_active: number;
  created_at: string;
}

export interface MailJobListRow {
  id: number;
  to_email: string;
  subject: string;
  status: string;
  attempts: number;
  max_attempts?: number;
  next_attempt_at?: string | null;
  last_error: string | null;
  job_type: string;
  context_order_id?: number | null;
  order_number?: string | null;
  created_at: string;
  updated_at: string;
  first_opened_at: string | null;
  bounce_noted_at: string | null;
}

export interface MailJobsQueryParams {
  orderId?: number;
  status?: '' | 'pending' | 'sending' | 'sent' | 'failed';
  jobType?: '' | 'transactional' | 'marketing';
  q?: string;
  limit?: number;
  offset?: number;
}

export interface MailJobsResponse {
  jobs: MailJobListRow[];
  total: number;
}

export async function fetchMailConfig(): Promise<MailConfigResponse> {
  const { data } = await apiClient.get<MailConfigResponse>('/mail/config');
  return data;
}

export async function fetchMailStats(): Promise<MailStatsResponse> {
  const { data } = await apiClient.get<MailStatsResponse>('/mail/stats');
  return data;
}

export async function fetchMailDiagnostics(): Promise<MailDiagnosticsResponse> {
  const { data } = await apiClient.get<MailDiagnosticsResponse>('/mail/diagnostics');
  return data;
}

export async function fetchOrderEmailRules(): Promise<{ rules: OrderEmailRuleRow[] }> {
  const { data } = await apiClient.get<{ rules: OrderEmailRuleRow[] }>('/mail/order-email-rules');
  return data;
}

export async function fetchOrderEmailTemplates(): Promise<{ templates: EmailTemplateRow[] }> {
  const { data } = await apiClient.get<{ templates: EmailTemplateRow[] }>('/mail/order-templates');
  return data;
}

export async function fetchOrderMailStatuses(): Promise<{ statuses: Array<{ id: number; name: string }> }> {
  const { data } = await apiClient.get<{ statuses: Array<{ id: number; name: string }> }>('/mail/order-statuses');
  return data;
}

export async function patchOrderEmailRule(
  id: number,
  patch: { is_active?: boolean; email_template_id?: number }
): Promise<void> {
  await apiClient.patch(`/mail/order-email-rules/${id}`, patch);
}

export async function createOrderEmailRule(payload: {
  to_status_id: number;
  email_template_id: number;
  is_active?: boolean;
}): Promise<void> {
  await apiClient.post('/mail/order-email-rules', payload);
}

export async function patchOrderEmailTemplate(
  id: number,
  patch: {
    name?: string;
    subject_template?: string;
    body_html_template?: string;
    body_text_template?: string | null;
    is_active?: boolean;
  }
): Promise<EmailTemplateRow> {
  const { data } = await apiClient.patch<{ ok: boolean; template: EmailTemplateRow }>(
    `/mail/order-templates/${id}`,
    patch
  );
  return data.template;
}

export async function fetchMailJobs(params: MailJobsQueryParams = {}): Promise<MailJobsResponse> {
  const query: Record<string, string | number> = {};
  if (params.orderId != null) query.orderId = params.orderId;
  if (params.status) query.status = params.status;
  if (params.jobType) query.jobType = params.jobType;
  if (params.q && params.q.trim()) query.q = params.q.trim();
  if (params.limit != null) query.limit = params.limit;
  if (params.offset != null) query.offset = params.offset;
  const { data } = await apiClient.get<MailJobsResponse>('/mail/jobs', { params: query });
  return {
    jobs: Array.isArray(data?.jobs) ? data.jobs : [],
    total: Number(data?.total ?? (Array.isArray(data?.jobs) ? data.jobs.length : 0)),
  };
}

export async function fetchMailJobsByOrder(
  orderId: number,
  limit = 30
): Promise<{ jobs: MailJobListRow[] }> {
  const data = await fetchMailJobs({ orderId, limit });
  return { jobs: data.jobs };
}

export async function postMailJobRetry(jobId: number): Promise<{ ok: boolean; id: number }> {
  const { data } = await apiClient.post<{ ok: boolean; id: number }>(`/mail/jobs/${jobId}/retry`);
  return data;
}

export async function postMailJobBounce(jobId: number): Promise<{ ok: boolean; id: number }> {
  const { data } = await apiClient.post<{ ok: boolean; id: number }>(`/mail/jobs/${jobId}/bounce`);
  return data;
}

export async function postMailTest(to: string, subject?: string): Promise<unknown> {
  const { data } = await apiClient.post('/mail/test', { to, subject });
  return data;
}
