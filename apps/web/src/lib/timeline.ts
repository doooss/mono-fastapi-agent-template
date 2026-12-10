import type {
  ApprovalRequestedEvent,
  ToolPermission,
  AgentEvent,
  RunEventOut,
  RunOut,
  RunStatus,
  Usage,
} from './types';

export interface ToolActivity {
  callId: string;
  name: string;
  agent: string;
  input: Record<string, unknown>;
  output: string | null;
  isError: boolean;
  durationMs: number | null;
  status: 'running' | 'done' | 'error';
  permission: ToolPermission;
  seq: number;
}

export interface SubagentActivity {
  callId: string;
  name: string;
  parentAgent: string;
  childAgentPath: string;
  task: string;
  output: string | null;
  isError: boolean;
  durationMs: number | null;
  status: 'running' | 'done' | 'error';
  seq: number;
}

interface TurnActivity {
  agent: string;
  turn: number;
  model: string;
  stopReason: string | null;
  usage: Usage | null;
  status: 'running' | 'completed';
  /** > 1 when earlier attempts at this turn were retried. */
  attempt: number;
  seq: number;
}

interface ContextNotice {
  seq: number;
  agent: string;
  kind: 'compacted' | 'edited';
  detail: string;
}

export interface RunInspection {
  runId: string;
  status: RunStatus;
  backend: string | null;
  model: string | null;
  stopReason: string | null;
  errorCode: string | null;
  errorMessage: string | null;
  turnsCount: number;
  durationMs: number | null;
  usage: Usage;
  turns: TurnActivity[];
  tools: ToolActivity[];
  subagents: SubagentActivity[];
  contextNotices: ContextNotice[];
  events: AgentEvent[];
}

export interface LiveRunState {
  runId: string;
  sessionId: string | null;
  prompt: string;
  status: RunStatus;
  displayOutput: string;
  currentMainTurnText: string;
  errorCode: string | null;
  errorMessage: string | null;
  events: AgentEvent[];
  createdAt: string;
}

const USAGE_COUNTS = [
  'input_tokens',
  'output_tokens',
  'cache_read_tokens',
  'cache_write_tokens',
] as const;

const ZERO_USAGE: Usage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_tokens: 0,
  cache_write_tokens: 0,
};

/** Same rule as agent_core `Usage.__add__`: unknown + unknown stays unknown, and a total that
 * mixes known and unknown input / output counts is partial (a lower bound). */
export function addUsage(a: Usage, b: Usage): Usage {
  const sum: Usage = { ...ZERO_USAGE, partial: Boolean(a.partial || b.partial) };
  for (const key of USAGE_COUNTS) {
    const x = a[key];
    const y = b[key];
    sum[key] = x == null && y == null ? null : (x ?? 0) + (y ?? 0);
    const counted = key === 'input_tokens' || key === 'output_tokens';
    if (counted && (x == null) !== (y == null)) sum.partial = true;
  }
  return sum;
}

export function createLiveRunState(prompt: string, runId = 'pending', sessionId: string | null = null): LiveRunState {
  return {
    runId,
    sessionId,
    prompt,
    status: 'running',
    displayOutput: '',
    currentMainTurnText: '',
    errorCode: null,
    errorMessage: null,
    events: [],
    createdAt: new Date().toISOString(),
  };
}

export function applyLiveEvent(state: LiveRunState, event: AgentEvent): LiveRunState {
  const nextEvents = event.type === 'text.delta' ? state.events : [...state.events, event];
  let { displayOutput, currentMainTurnText, status, errorCode, errorMessage, sessionId, runId } = state;

  if (event.run_id) {
    runId = event.run_id;
  }

  switch (event.type) {
    case 'run.started':
      sessionId = event.session_id;
      break;
    case 'turn.started':
      if (event.agent === 'main') {
        currentMainTurnText = '';
      }
      break;
    case 'text.delta':
      if (event.agent === 'main') {
        currentMainTurnText += event.text;
        displayOutput = currentMainTurnText;
      }
      break;
    case 'run.completed':
      status = 'completed';
      displayOutput = event.output;
      break;
    case 'run.failed':
      status = 'failed';
      errorCode = event.code;
      errorMessage = event.message;
      break;
  }

  return {
    ...state,
    runId,
    sessionId,
    status,
    displayOutput,
    currentMainTurnText,
    errorCode,
    errorMessage,
    events: nextEvents,
  };
}

export function normalizeStoredEvents(runId: string, rows: RunEventOut[]): AgentEvent[] {
  return rows.map((row) => ({
    ...row.payload,
    run_id: runId,
    seq: row.seq,
    ts: row.ts,
    agent: row.agent,
    type: row.type,
  })) as AgentEvent[];
}

export function extractFailureMessage(events: AgentEvent[]): string | null {
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const ev = events[i];
    if (ev && ev.type === 'run.failed') {
      return ev.message;
    }
  }
  return null;
}

export function buildRunInspection(
  runId: string,
  events: AgentEvent[],
  runMeta?: RunOut | null,
  fallback?: {
    status?: RunStatus;
    errorCode?: string | null;
    errorMessage?: string | null;
  },
): RunInspection {
  let status: RunStatus = runMeta?.status ?? fallback?.status ?? 'running';
  let backend: string | null = null;
  let model: string | null = null;
  let stopReason: string | null = runMeta?.stop_reason ?? null;
  let errorCode: string | null = runMeta?.error_code ?? fallback?.errorCode ?? null;
  let errorMessage: string | null = fallback?.errorMessage ?? null;
  let turnsCount = runMeta?.turns ?? 0;
  let durationMs: number | null = runMeta?.duration_ms ?? null;
  let usage: Usage = runMeta
    ? {
        input_tokens: runMeta.input_tokens,
        output_tokens: runMeta.output_tokens,
        cache_read_tokens: runMeta.cache_read_tokens,
        cache_write_tokens: runMeta.cache_write_tokens,
        partial: runMeta.usage_partial ?? false,
      }
    : ZERO_USAGE;

  const turns: TurnActivity[] = [];
  const turnByKey = new Map<string, TurnActivity>();
  const tools: ToolActivity[] = [];
  const toolByKey = new Map<string, ToolActivity>();
  const subagents: SubagentActivity[] = [];
  const subagentByKey = new Map<string, SubagentActivity>();
  const contextNotices: ContextNotice[] = [];

  let computedTurns = 0;
  let computedUsage: Usage | null = null;
  let retriedTurn = false;

  for (const event of events) {
    switch (event.type) {
      case 'run.started':
        backend = event.backend;
        model = event.model;
        break;
      case 'turn.started': {
        const key = `${event.agent}:${event.turn}`;
        const retried = (event.attempt ?? 1) > 1 ? turnByKey.get(key) : undefined;
        if (retried) {
          // A retry of the same turn: one entry, not an orphan that never completes.
          retried.attempt = event.attempt ?? retried.attempt;
          retried.status = 'running';
          // The abandoned attempt may have used tokens nobody reported.
          retriedTurn = true;
          break;
        }
        const item: TurnActivity = {
          agent: event.agent,
          turn: event.turn,
          model: event.model,
          stopReason: null,
          usage: null,
          status: 'running',
          attempt: event.attempt ?? 1,
          seq: event.seq,
        };
        turns.push(item);
        turnByKey.set(key, item);
        break;
      }
      case 'turn.completed': {
        const key = `${event.agent}:${event.turn}`;
        const existing = turnByKey.get(key);
        if (existing) {
          existing.stopReason = event.stop_reason;
          existing.usage = event.usage;
          existing.status = 'completed';
        } else {
          const item: TurnActivity = {
            agent: event.agent,
            turn: event.turn,
            model: model ?? '',
            stopReason: event.stop_reason,
            usage: event.usage,
            status: 'completed',
            attempt: 1,
            seq: event.seq,
          };
          turns.push(item);
          turnByKey.set(key, item);
        }
        computedTurns += 1;
        computedUsage = computedUsage ? addUsage(computedUsage, event.usage) : event.usage;
        break;
      }
      case 'tool.call': {
        const key = `${event.agent}:${event.call_id}`;
        const item: ToolActivity = {
          callId: event.call_id,
          name: event.name,
          agent: event.agent,
          input: event.input,
          output: null,
          isError: false,
          durationMs: null,
          status: 'running',
          permission: event.permission ?? 'allow',
          seq: event.seq,
        };
        tools.push(item);
        toolByKey.set(key, item);
        break;
      }
      case 'tool.result': {
        const key = `${event.agent}:${event.call_id}`;
        const existing = toolByKey.get(key);
        if (existing) {
          existing.output = event.output;
          existing.isError = event.is_error;
          existing.durationMs = event.duration_ms;
          existing.status = event.is_error ? 'error' : 'done';
        } else {
          tools.push({
            callId: event.call_id,
            name: event.name,
            agent: event.agent,
            input: {},
            output: event.output,
            isError: event.is_error,
            durationMs: event.duration_ms,
            status: event.is_error ? 'error' : 'done',
            permission: 'allow',
            seq: event.seq,
          });
        }
        break;
      }
      case 'subagent.started': {
        const key = `${event.agent}:${event.call_id}`;
        const item: SubagentActivity = {
          callId: event.call_id,
          name: event.name,
          parentAgent: event.agent,
          childAgentPath: `${event.agent}/${event.name}#${event.call_id}`,
          task: event.task,
          output: null,
          isError: false,
          durationMs: null,
          status: 'running',
          seq: event.seq,
        };
        subagents.push(item);
        subagentByKey.set(key, item);
        break;
      }
      case 'subagent.completed': {
        const key = `${event.agent}:${event.call_id}`;
        const existing = subagentByKey.get(key);
        if (existing) {
          existing.output = event.output;
          existing.isError = event.is_error;
          existing.durationMs = event.duration_ms;
          existing.status = event.is_error ? 'error' : 'done';
        }
        break;
      }
      case 'context.compacted':
        contextNotices.push({
          seq: event.seq,
          agent: event.agent,
          kind: 'compacted',
          detail:
            event.pre_tokens !== null
              ? `컨텍스트 압축됨 (압축 전 ${event.pre_tokens.toLocaleString()} tokens)`
              : '컨텍스트 압축됨',
        });
        break;
      case 'context.edited':
        contextNotices.push({
          seq: event.seq,
          agent: event.agent,
          kind: 'edited',
          detail: `도구 결과 ${event.cleared_tool_uses}건 정리 (${event.cleared_input_tokens.toLocaleString()} tokens 절감)`,
        });
        break;
      case 'run.completed':
        status = 'completed';
        stopReason = event.stop_reason;
        turnsCount = event.turns;
        durationMs = event.duration_ms;
        usage = event.usage;
        break;
      case 'run.failed':
        status = 'failed';
        errorCode = event.code;
        errorMessage = event.message;
        break;
      case 'text.delta':
        break;
    }
  }

  if (turnsCount === 0 && computedTurns > 0) {
    turnsCount = computedTurns;
    usage = computedUsage ?? ZERO_USAGE;
    if (retriedTurn) usage = { ...usage, partial: true };
  }

  return {
    runId,
    status,
    backend,
    model,
    stopReason,
    errorCode,
    errorMessage,
    turnsCount,
    durationMs,
    usage,
    turns,
    tools,
    subagents,
    contextNotices,
    events,
  };
}

/** 승인을 기다리며 멈춘 run 의 도구 호출 — 멈추지 않은 run 이면 빈 목록 */
export function waitingApprovals(events: readonly AgentEvent[]): ApprovalRequestedEvent[] {
  const end = events.find((e) => e.type === 'run.completed');
  if (end?.type !== 'run.completed' || end.stop_reason !== 'approval_required') return [];
  return events.filter((e): e is ApprovalRequestedEvent => e.type === 'approval.requested');
}
