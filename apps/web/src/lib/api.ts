import { parseSseStream } from './sse';
import type {
  AgentEvent,
  AgentOut,
  DeletedSessionOut,
  ErrorResponse,
  HealthOut,
  Page,
  RunEventOut,
  RunOut,
  RunRequest,
  SessionOut,
  StandardResponse,
} from './types';

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly systemMessage: string | string[] | null;
  readonly requestId: string | null;

  constructor(
    message: string,
    options: {
      status: number;
      code: string;
      systemMessage?: string | string[] | null;
      requestId?: string | null;
    },
  ) {
    super(message);
    this.name = 'ApiError';
    this.status = options.status;
    this.code = options.code;
    this.systemMessage = options.systemMessage ?? null;
    this.requestId = options.requestId ?? null;
  }
}

export function resolveApiBaseUrl(configured?: string): string {
  const raw = configured ?? import.meta.env.VITE_API_BASE_URL ?? '';
  return raw.trim().replace(/\/+$/, '');
}

export function buildApiUrl(path: string, baseUrl = resolveApiBaseUrl()): string {
  const normalizedBase = baseUrl.trim().replace(/\/+$/, '');
  const normalizedPath = path.startsWith('/') ? path : `/${path}`;
  return `${normalizedBase}${normalizedPath}`;
}

async function parseErrorResponse(response: Response): Promise<ApiError> {
  const requestId = response.headers.get('x-request-id');
  try {
    const body = (await response.json()) as Partial<ErrorResponse>;
    return new ApiError(body.message || `요청에 실패했습니다 (${response.status}).`, {
      status: body.statusCode ?? response.status,
      code: body.code || 'HTTP_ERROR',
      systemMessage: body.systemMessage ?? null,
      requestId,
    });
  } catch {
    return new ApiError(`서버 응답 오류 (${response.status})`, {
      status: response.status,
      code: 'HTTP_ERROR',
      requestId,
    });
  }
}

async function requestJson<T>(
  path: string,
  init?: RequestInit,
  fetchImpl: typeof fetch = fetch,
  baseUrl?: string,
): Promise<T> {
  const response = await fetchImpl(buildApiUrl(path, baseUrl), {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  });
  if (!response.ok) {
    throw await parseErrorResponse(response);
  }
  const envelope = (await response.json()) as StandardResponse<T>;
  return envelope.data;
}

export function getHealth(fetchImpl?: typeof fetch, baseUrl?: string): Promise<HealthOut> {
  return requestJson<HealthOut>('/v1/health', undefined, fetchImpl, baseUrl);
}

export function listAgents(fetchImpl?: typeof fetch, baseUrl?: string): Promise<AgentOut[]> {
  return requestJson<AgentOut[]>('/v1/agents', undefined, fetchImpl, baseUrl);
}

export function listSessions(
  params: { page?: number; limit?: number; agent?: string } = {},
  fetchImpl?: typeof fetch,
  baseUrl?: string,
): Promise<Page<SessionOut>> {
  const qs = new URLSearchParams();
  if (params.page !== undefined) qs.set('page', String(params.page));
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  if (params.agent) qs.set('agent', params.agent);
  const query = qs.toString();
  return requestJson<Page<SessionOut>>(
    query ? `/v1/sessions?${query}` : '/v1/sessions',
    undefined,
    fetchImpl,
    baseUrl,
  );
}

export function getSession(
  sessionId: string,
  fetchImpl?: typeof fetch,
  baseUrl?: string,
): Promise<SessionOut> {
  return requestJson<SessionOut>(
    `/v1/sessions/${encodeURIComponent(sessionId)}`,
    undefined,
    fetchImpl,
    baseUrl,
  );
}

export function deleteSession(
  sessionId: string,
  fetchImpl?: typeof fetch,
  baseUrl?: string,
): Promise<DeletedSessionOut> {
  return requestJson<DeletedSessionOut>(
    `/v1/sessions/${encodeURIComponent(sessionId)}`,
    { method: 'DELETE' },
    fetchImpl,
    baseUrl,
  );
}

export function listSessionRuns(
  sessionId: string,
  params: { page?: number; limit?: number } = {},
  fetchImpl?: typeof fetch,
  baseUrl?: string,
): Promise<Page<RunOut>> {
  const qs = new URLSearchParams();
  if (params.page !== undefined) qs.set('page', String(params.page));
  if (params.limit !== undefined) qs.set('limit', String(params.limit));
  const query = qs.toString();
  return requestJson<Page<RunOut>>(
    query
      ? `/v1/sessions/${encodeURIComponent(sessionId)}/runs?${query}`
      : `/v1/sessions/${encodeURIComponent(sessionId)}/runs`,
    undefined,
    fetchImpl,
    baseUrl,
  );
}

export function getRun(
  runId: string,
  fetchImpl?: typeof fetch,
  baseUrl?: string,
): Promise<RunOut> {
  return requestJson<RunOut>(
    `/v1/runs/${encodeURIComponent(runId)}`,
    undefined,
    fetchImpl,
    baseUrl,
  );
}

export function listRunEvents(
  runId: string,
  fetchImpl?: typeof fetch,
  baseUrl?: string,
): Promise<RunEventOut[]> {
  return requestJson<RunEventOut[]>(
    `/v1/runs/${encodeURIComponent(runId)}/events`,
    undefined,
    fetchImpl,
    baseUrl,
  );
}

export interface StreamRunHeaders {
  sessionId: string | null;
  runId: string | null;
  requestId: string | null;
}

export async function streamAgentRun(
  agentName: string,
  body: RunRequest,
  options: {
    signal?: AbortSignal;
    onHeaders?: (headers: StreamRunHeaders) => void;
    onEvent: (event: AgentEvent) => void;
    fetchImpl?: typeof fetch;
    baseUrl?: string;
  },
): Promise<StreamRunHeaders> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const payload: Record<string, unknown> = { input: body.input };
  if (body.session_id) payload.session_id = body.session_id;
  if (body.backend) payload.backend = body.backend;

  const response = await fetchImpl(
    buildApiUrl(`/v1/agents/${encodeURIComponent(agentName)}/runs`, options.baseUrl),
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify(payload),
      signal: options.signal,
    },
  );

  if (!response.ok) {
    throw await parseErrorResponse(response);
  }

  const headers: StreamRunHeaders = {
    sessionId: response.headers.get('x-session-id'),
    runId: response.headers.get('x-run-id'),
    requestId: response.headers.get('x-request-id'),
  };
  options.onHeaders?.(headers);

  if (!response.body) {
    return headers;
  }

  for await (const raw of parseSseStream(response.body)) {
    if (!raw.data) continue;
    let parsed: AgentEvent;
    try {
      parsed = JSON.parse(raw.data) as AgentEvent;
    } catch {
      continue;
    }
    options.onEvent(parsed);
  }
  return headers;
}
