import { describe, expect, it } from 'vitest';

import { formatTokens } from '../lib/format';
import {
  addUsage,
  applyLiveEvent,
  buildRunInspection,
  createLiveRunState,
  extractFailureMessage,
  normalizeStoredEvents,
  waitingApprovals,
} from '../lib/timeline';
import type { AgentEvent, RunEventOut, RunOut } from '../lib/types';

describe('timeline state and inspection', () => {
  it('streams only main-agent text deltas and keeps subagent delegations distinct', () => {
    let live = createLiveRunState('조사해줘');
    const events: AgentEvent[] = [
      {
        run_id: 'run1',
        seq: 1,
        ts: 1,
        agent: 'main',
        type: 'run.started',
        backend: 'messages',
        model: 'claude-opus-5-5',
        session_id: 'sess1',
      },
      { run_id: 'run1', seq: 2, ts: 2, agent: 'main', type: 'turn.started', turn: 1, model: 'claude-opus-5-5' },
      { run_id: 'run1', seq: 3, ts: 3, agent: 'main', type: 'text.delta', text: '찾아볼게요.' },
      {
        run_id: 'run1',
        seq: 4,
        ts: 4,
        agent: 'main',
        type: 'subagent.started',
        call_id: 'c1',
        name: 'researcher',
        task: '조사 A',
      },
      {
        run_id: 'run1',
        seq: 5,
        ts: 5,
        agent: 'main/researcher#c1',
        type: 'text.delta',
        text: '서브에이전트 텍스트는 메인 말풍선에 섞이지 않음',
      },
      {
        run_id: 'run1',
        seq: 6,
        ts: 6,
        agent: 'main',
        type: 'subagent.completed',
        call_id: 'c1',
        name: 'researcher',
        output: '조사 결과',
        is_error: false,
        duration_ms: 420,
      },
      { run_id: 'run1', seq: 7, ts: 7, agent: 'main', type: 'turn.started', turn: 2, model: 'claude-opus-5-5' },
      { run_id: 'run1', seq: 8, ts: 8, agent: 'main', type: 'text.delta', text: '최종 ' },
      { run_id: 'run1', seq: 9, ts: 9, agent: 'main', type: 'text.delta', text: '답변' },
      {
        run_id: 'run1',
        seq: 10,
        ts: 10,
        agent: 'main',
        type: 'run.completed',
        session_id: 'sess1',
        stop_reason: 'end_turn',
        output: '최종 답변',
        turns: 2,
        usage: { input_tokens: 100, output_tokens: 50, cache_read_tokens: 10, cache_write_tokens: 0 },
        duration_ms: 950,
      },
    ];

    for (const event of events) {
      live = applyLiveEvent(live, event);
    }

    expect(live.status).toBe('completed');
    expect(live.sessionId).toBe('sess1');
    expect(live.displayOutput).toBe('최종 답변');
    expect(live.events.some((e) => e.type === 'text.delta')).toBe(false);

    const inspection = buildRunInspection('run1', live.events);
    expect(inspection.backend).toBe('messages');
    expect(inspection.subagents).toHaveLength(1);
    expect(inspection.subagents[0]?.childAgentPath).toBe('main/researcher#c1');
    expect(inspection.subagents[0]?.status).toBe('done');
    expect(inspection.usage.input_tokens).toBe(100);
  });

  it('normalizes stored RunEventOut rows and pairs tool calls with results', () => {
    const stored: RunEventOut[] = [
      {
        seq: 1,
        type: 'tool.call',
        agent: 'main',
        ts: 100,
        payload: { call_id: 't1', name: 'lookup', input: { id: 'ORD-1' } },
      },
      {
        seq: 2,
        type: 'tool.result',
        agent: 'main',
        ts: 101,
        payload: { call_id: 't1', name: 'lookup', output: 'not found', is_error: true, duration_ms: 35 },
      },
      {
        seq: 3,
        type: 'context.compacted',
        agent: 'main',
        ts: 102,
        payload: { pre_tokens: 12000 },
      },
    ];

    const normalized = normalizeStoredEvents('run2', stored);
    const inspection = buildRunInspection('run2', normalized);

    expect(inspection.tools).toHaveLength(1);
    expect(inspection.tools[0]?.status).toBe('error');
    expect(inspection.tools[0]?.durationMs).toBe(35);
    // 판정 필드가 없는 이전 기록은 allow 로 읽는다
    expect(inspection.tools[0]?.permission).toBe('allow');
    expect(inspection.contextNotices).toHaveLength(1);
    expect(inspection.contextNotices[0]?.kind).toBe('compacted');
  });

  it('aggregates completed turn usage for failed or cancelled runs and respects fallback status', () => {
    const events: AgentEvent[] = [
      {
        run_id: 'run3',
        seq: 1,
        ts: 1,
        agent: 'main',
        type: 'turn.started',
        turn: 1,
        model: 'claude-opus-5-5',
      },
      {
        run_id: 'run3',
        seq: 2,
        ts: 2,
        agent: 'main',
        type: 'turn.completed',
        turn: 1,
        stop_reason: 'tool_use',
        usage: { input_tokens: 80, output_tokens: 20, cache_read_tokens: 5, cache_write_tokens: 0 },
      },
      {
        run_id: 'run3',
        seq: 3,
        ts: 3,
        agent: 'main',
        type: 'run.failed',
        code: 'UPSTREAM_UNAVAILABLE',
        message: 'upstream down',
      },
    ];
    const failedMeta: RunOut = {
      id: 'run3',
      session_id: 's1',
      status: 'failed',
      prompt: 'hi',
      output: null,
      stop_reason: null,
      error_code: 'UPSTREAM_UNAVAILABLE',
      turns: 0,
      input_tokens: 0,
      output_tokens: 0,
      cache_read_tokens: 0,
      cache_write_tokens: 0,
      duration_ms: null,
      created_at: '2026-12-07T00:00:00Z',
      completed_at: '2026-12-07T00:00:01Z',
    };

    const inspection = buildRunInspection('run3', events, failedMeta);
    expect(inspection.turnsCount).toBe(1);
    expect(inspection.usage.input_tokens).toBe(80);
    expect(inspection.usage.output_tokens).toBe(20);
    expect(inspection.errorCode).toBe('UPSTREAM_UNAVAILABLE');
    expect(inspection.errorMessage).toBe('upstream down');
    expect(extractFailureMessage(events)).toBe('upstream down');

    const cancelled = buildRunInspection('run4', events.slice(0, 2), null, {
      status: 'cancelled',
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.turnsCount).toBe(1);
  });

  it('keeps the permission verdict of a call that did not run', () => {
    const inspection = buildRunInspection(
      'run3',
      normalizeStoredEvents('run3', [
        {
          seq: 1,
          type: 'tool.call',
          agent: 'main',
          ts: 1,
          payload: { call_id: 't1', name: 'send_email', input: {}, permission: 'ask' },
        },
      ]),
    );
    expect(inspection.tools[0]?.permission).toBe('ask');
  });

  it('lists the calls a run stopped at only when it stopped for approval', () => {
    const asked: AgentEvent = {
      type: 'approval.requested',
      run_id: 'r',
      seq: 2,
      ts: 1,
      agent: 'main',
      call_id: 'c1',
      name: 'send_note',
      input: { text: 'hi' },
      permission: 'ask',
      reason: 'external needs approval',
    };
    const end = (stop_reason: 'approval_required' | 'end_turn'): AgentEvent => ({
      type: 'run.completed',
      run_id: 'r',
      seq: 3,
      ts: 2,
      agent: 'main',
      session_id: 's',
      stop_reason,
      output: '',
      turns: 1,
      usage: { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
      duration_ms: 1,
    });
    expect(waitingApprovals([asked, end('approval_required')]).map((e) => e.call_id)).toEqual(['c1']);
    expect(waitingApprovals([asked, end('end_turn')])).toEqual([]);
    expect(waitingApprovals([asked])).toEqual([]);
  });
});

describe('usage', () => {
  const known = { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 };
  const unknown = {
    input_tokens: null,
    output_tokens: null,
    cache_read_tokens: null,
    cache_write_tokens: null,
  };

  it('keeps unknown counts unknown and marks a mixed total as a lower bound', () => {
    expect(addUsage(known, known)).toMatchObject({ input_tokens: 20, partial: false });
    expect(addUsage(unknown, unknown)).toMatchObject({ input_tokens: null, partial: false });
    expect(addUsage(known, unknown)).toMatchObject({ input_tokens: 10, partial: true });
    expect(addUsage(addUsage(known, unknown), known).partial).toBe(true);
    const cacheOnly = { ...known, cache_read_tokens: null };
    expect(addUsage(known, cacheOnly)).toMatchObject({ input_tokens: 20, partial: false });
  });

  it('shows an unknown count as a dash and a lower bound with ≥', () => {
    expect(formatTokens(null)).toBe('—');
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(1500, true)).toBe('≥1.5k');
  });
});

describe('retried turns', () => {
  it('drops the abandoned attempt and keeps one turn entry', () => {
    const base = { run_id: 'run4', agent: 'main' };
    const events: AgentEvent[] = [
      { ...base, seq: 1, ts: 1, type: 'turn.started', turn: 1, model: 'm' },
      { ...base, seq: 2, ts: 2, type: 'text.delta', text: 'half an ans' },
      { ...base, seq: 3, ts: 3, type: 'turn.started', turn: 1, model: 'm', attempt: 2 },
      { ...base, seq: 4, ts: 4, type: 'text.delta', text: 'the answer' },
      {
        ...base,
        seq: 5,
        ts: 5,
        type: 'turn.completed',
        turn: 1,
        stop_reason: 'end_turn',
        usage: { input_tokens: 10, output_tokens: 5, cache_read_tokens: 0, cache_write_tokens: 0 },
      },
    ];
    let live = createLiveRunState('q');
    for (const event of events) {
      live = applyLiveEvent(live, event);
    }
    expect(live.displayOutput).toBe('the answer');

    const inspection = buildRunInspection('run4', live.events);
    expect(inspection.turns).toHaveLength(1);
    expect(inspection.turns[0]).toMatchObject({ turn: 1, attempt: 2, status: 'completed' });
    expect(inspection.usage).toMatchObject({ input_tokens: 10, partial: true });
  });
});
