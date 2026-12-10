import type { RunStatus } from './types';

/** `—` for a count that was never reported: unknown is not 0. */
export function formatTokens(count: number | null | undefined, atLeast = false): string {
  if (count === null || count === undefined) {
    return '—';
  }
  if (atLeast) {
    return `≥${formatTokens(count)}`;
  }
  if (count >= 1_000_000) {
    return `${(count / 1_000_000).toFixed(2)}M`;
  }
  if (count >= 1_000) {
    return `${(count / 1_000).toFixed(1)}k`;
  }
  return String(count);
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1_000) return `${ms}ms`;
  const seconds = ms / 1_000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const mins = Math.floor(seconds / 60);
  const rem = Math.round(seconds % 60);
  return `${mins}m ${rem}s`;
}

export function formatRelativeTime(iso: string, nowMs = Date.now()): string {
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso;
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1_000));
  if (diffSec < 60) return '방금 전';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}분 전`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour}시간 전`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay}일 전`;
  return new Date(ts).toLocaleDateString('ko-KR', { month: 'short', day: 'numeric' });
}

export function backendLabel(backend: string): string {
  switch (backend) {
    case 'messages':
      return 'Messages API';
    case 'agent_sdk':
      return 'Claude Agent SDK';
    case 'managed':
      return 'Managed Agents';
    default:
      return backend;
  }
}

export function statusLabel(status: RunStatus): string {
  switch (status) {
    case 'running':
      return '실행 중';
    case 'completed':
      return '완료';
    case 'failed':
      return '실패';
    case 'cancelled':
      return '중단됨';
  }
}
