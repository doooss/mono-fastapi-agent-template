import { afterEach, describe, expect, it, vi } from 'vitest';

import { ApiError, buildApiUrl, listAgents, streamAgentRun } from '../lib/api';

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('api client', () => {
  it('builds URLs for same-origin proxy and explicit API origin', () => {
    expect(buildApiUrl('/v1/agents', '')).toBe('/v1/agents');
    expect(buildApiUrl('/v1/agents', 'https://api.example.com/')).toBe(
      'https://api.example.com/v1/agents',
    );
  });

  it('parses error envelopes into ApiError', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            statusCode: 409,
            statusMessage: 'CONFLICT',
            message: '이 세션에서 이미 실행 중인 요청이 있습니다.',
            systemMessage: null,
            code: 'RUN_IN_PROGRESS',
            data: null,
            path: '/v1/agents/assistant/runs',
            timestamp: '2026-12-07T00:00:00Z',
          }),
          { status: 409, headers: { 'content-type': 'application/json', 'x-request-id': 'req-1' } },
        ),
    );

    await expect(
      streamAgentRun('assistant', { input: 'hi' }, { onEvent: () => {} }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 409,
      code: 'RUN_IN_PROGRESS',
      requestId: 'req-1',
    } satisfies Partial<ApiError>);
  });

  it('unwraps StandardResponse data envelopes', async () => {
    vi.stubGlobal(
      'fetch',
      async () =>
        new Response(
          JSON.stringify({
            data: [
              {
                name: 'assistant',
                description: 'Helper',
                model: 'claude-opus-5-5',
                tools: [],
                subagents: ['researcher'],
                default_backend: 'messages',
                backends: ['messages', 'agent_sdk', 'managed'],
              },
            ],
            statusCode: 200,
            statusMessage: 'OK',
            spendTime: '2ms',
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    );

    const agents = await listAgents();
    expect(agents).toHaveLength(1);
    expect(agents[0]?.default_backend).toBe('messages');
  });

  it('sends approval answers without an input when resuming', async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } });
    });
    await streamAgentRun(
      'assistant',
      { session_id: 's1', approvals: { c1: 'approve' } },
      { onEvent: () => {} },
    );
    expect(bodies).toEqual([{ session_id: 's1', approvals: { c1: 'approve' } }]);
  });
});
