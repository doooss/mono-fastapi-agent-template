export type StopReason =
  | 'end_turn'
  | 'max_turns'
  | 'refusal'
  | 'budget'
  | 'cancelled'
  /** 사람 승인을 기다리는 도구 호출에서 멈췄다 — 다음 요청의 approvals 로 이어 간다 */
  | 'approval_required';

export type RunStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface Page<T> {
  items: T[];
  pagination: {
    total: number;
    page: number;
    limit: number;
    totalPages: number;
    isLast: boolean;
  };
}

export interface HealthOut {
  status: string;
  db: string;
  version: string;
}

export interface AgentOut {
  name: string;
  description: string;
  model: string;
  tools: string[];
  subagents: string[];
  default_backend: string;
  backends: string[];
}

export interface SessionOut {
  id: string;
  agent: string;
  backend: string;
  title: string;
  created_at: string;
  updated_at: string;
}

export type ApprovalAnswer = 'approve' | 'deny';

export interface RunRequest {
  /** 새 메시지. 없으면 approvals 만 답하고 이어 간다 */
  input?: string;
  session_id?: string | null;
  backend?: string | null;
  /** 멈춘 도구 호출에 대한 답 — call_id 로 맞춘다. 빠진 호출은 거부된다 */
  approvals?: Record<string, ApprovalAnswer>;
}

export interface RunOut {
  id: string;
  session_id: string;
  status: RunStatus;
  prompt: string;
  output: string | null;
  stop_reason: string | null;
  error_code: string | null;
  turns: number;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  duration_ms: number | null;
  created_at: string;
  completed_at: string | null;
}

export interface RunEventOut {
  seq: number;
  type: string;
  agent: string;
  ts: number;
  payload: Record<string, unknown>;
}

export interface Usage {
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number;
  cache_write_tokens: number;
  context_tokens?: number;
}

interface BaseEvent {
  run_id: string;
  seq: number;
  ts: number;
  agent: string;
}

export interface RunStartedEvent extends BaseEvent {
  type: 'run.started';
  backend: string;
  model: string;
  session_id: string;
}

export interface TurnStartedEvent extends BaseEvent {
  type: 'turn.started';
  turn: number;
  model: string;
}

export interface TextDeltaEvent extends BaseEvent {
  type: 'text.delta';
  text: string;
}

export interface TurnCompletedEvent extends BaseEvent {
  type: 'turn.completed';
  turn: number;
  stop_reason: string | null;
  usage: Usage;
}

export interface ToolCallEvent extends BaseEvent {
  type: 'tool.call';
  call_id: string;
  name: string;
  input: Record<string, unknown>;
  /** 권한 판정 — allow 가 아니면 도구는 실행되지 않았다. 이전 기록에는 없다 */
  permission?: ToolPermission;
}

/** allow: 정책으로 실행, approved: 사람이 승인해 실행, 나머지는 실행되지 않았다 */
export type ToolPermission = 'allow' | 'approved' | 'ask' | 'human_only' | 'deny';

export interface ToolResultEvent extends BaseEvent {
  type: 'tool.result';
  call_id: string;
  name: string;
  output: string;
  is_error: boolean;
  duration_ms: number;
}

export interface SubagentStartedEvent extends BaseEvent {
  type: 'subagent.started';
  call_id: string;
  name: string;
  task: string;
  permission?: 'allow' | 'approved';
}

export interface SubagentCompletedEvent extends BaseEvent {
  type: 'subagent.completed';
  call_id: string;
  name: string;
  output: string;
  is_error: boolean;
  duration_ms: number;
}

export interface ContextCompactedEvent extends BaseEvent {
  type: 'context.compacted';
  pre_tokens: number | null;
}

export interface ContextEditedEvent extends BaseEvent {
  type: 'context.edited';
  cleared_tool_uses: number;
  cleared_input_tokens: number;
}

export interface RunCompletedEvent extends BaseEvent {
  type: 'run.completed';
  session_id: string;
  stop_reason: StopReason;
  output: string;
  turns: number;
  usage: Usage;
  duration_ms: number;
}

export interface ApprovalRequestedEvent extends BaseEvent {
  type: 'approval.requested';
  call_id: string;
  name: string;
  input: Record<string, unknown>;
  permission: 'ask' | 'human_only';
  reason: string;
}

export interface RunFailedEvent extends BaseEvent {
  type: 'run.failed';
  code: string;
  message: string;
}

export type AgentEvent =
  | RunStartedEvent
  | ApprovalRequestedEvent
  | TurnStartedEvent
  | TextDeltaEvent
  | TurnCompletedEvent
  | ToolCallEvent
  | ToolResultEvent
  | SubagentStartedEvent
  | SubagentCompletedEvent
  | ContextCompactedEvent
  | ContextEditedEvent
  | RunCompletedEvent
  | RunFailedEvent;
