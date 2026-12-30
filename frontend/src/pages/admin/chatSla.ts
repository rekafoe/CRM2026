export type ChatSlaLevel = 'normal' | 'warning' | 'critical';

export interface ChatSlaInfo {
  label: string;
  level: ChatSlaLevel;
  minutes: number;
}

export function parseChatTimestampMs(value: string | null | undefined): number | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const normalized = trimmed.includes('T') ? trimmed : `${trimmed.replace(' ', 'T')}Z`;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

export function formatWaitingSla(
  waitingSince: string | null | undefined,
  nowMs: number,
): ChatSlaInfo | null {
  const sinceMs = parseChatTimestampMs(waitingSince);
  if (sinceMs == null) return null;

  const minutes = Math.floor(Math.max(0, nowMs - sinceMs) / 60_000);
  let label: string;
  if (minutes < 1) {
    label = '<1 мин';
  } else if (minutes < 60) {
    label = `ждёт ${minutes} мин`;
  } else if (minutes < 1440) {
    const hours = Math.floor(minutes / 60);
    const rem = minutes % 60;
    label = rem > 0 ? `ждёт ${hours} ч ${rem} мин` : `ждёт ${hours} ч`;
  } else {
    const days = Math.floor(minutes / 1440);
    label = `ждёт ${days} д`;
  }

  let level: ChatSlaLevel;
  if (minutes >= 30) {
    level = 'critical';
  } else if (minutes >= 15) {
    level = 'warning';
  } else {
    level = 'normal';
  }

  return { label, level, minutes };
}
