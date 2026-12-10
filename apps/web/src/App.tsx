import { AlertCircle, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { ApprovalPanel } from './components/ApprovalPanel';
import { ChatTimeline } from './components/ChatTimeline';
import { Composer } from './components/Composer';
import { ExecutionInspector } from './components/ExecutionInspector';
import { HeaderBar } from './components/HeaderBar';
import { SessionSidebar } from './components/SessionSidebar';
import {
  ApiError,
  deleteSession,
  getHealth,
  getRun,
  getSession,
  listAgents,
  listRunEvents,
  listSessionRuns,
  listSessions,
  streamAgentRun,
} from './lib/api';
import {
  applyLiveEvent,
  buildRunInspection,
  createLiveRunState,
  extractFailureMessage,
  normalizeStoredEvents,
  waitingApprovals,
  type LiveRunState,
} from './lib/timeline';
import type {
  AgentEvent,
  AgentOut,
  ApprovalAnswer,
  HealthOut,
  RunOut,
  SessionOut,
} from './lib/types';

const RECONCILE_POLL_DELAYS_MS = [200, 400, 800, 1200, 2000, 2000, 3000];

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function readSessionIdFromUrl(): string | null {
  const params = new URLSearchParams(window.location.search);
  return params.get('session');
}

function writeSessionIdToUrl(sessionId: string | null): void {
  const url = new URL(window.location.href);
  if (sessionId) {
    url.searchParams.set('session', sessionId);
  } else {
    url.searchParams.delete('session');
  }
  window.history.replaceState(null, '', url.toString());
}

export function App() {
  const [health, setHealth] = useState<HealthOut | 'loading' | 'offline'>('loading');

  const [agents, setAgents] = useState<AgentOut[]>([]);
  const [draftAgent, setDraftAgent] = useState('');
  const [draftBackend, setDraftBackend] = useState('messages');

  const [sessions, setSessions] = useState<SessionOut[]>([]);
  const [sessionsLoading, setSessionsLoading] = useState(false);
  const [agentFilter, setAgentFilter] = useState('');

  const [activeSession, setActiveSession] = useState<SessionOut | null>(null);
  const [runs, setRuns] = useState<RunOut[]>([]);
  const [runsLoading, setRunsLoading] = useState(false);
  const [liveRun, setLiveRun] = useState<LiveRunState | null>(null);
  const [reconciling, setReconciling] = useState(false);

  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [eventsByRunId, setEventsByRunId] = useState<Record<string, AgentEvent[]>>({});
  const [inspectorLoading, setInspectorLoading] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);

  const [bannerError, setBannerError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const sessionLoadSeqRef = useRef(0);
  const sessionsLoadSeqRef = useRef(0);
  const eventLoadSeqRef = useRef(0);
  const agentFilterRef = useRef(agentFilter);
  agentFilterRef.current = agentFilter;

  const effectiveAgentName = activeSession?.agent ?? draftAgent;
  const effectiveBackend = activeSession?.backend ?? draftBackend;
  const isStreaming = liveRun?.status === 'running';
  const liveRunId = liveRun?.runId ?? null;

  const reportError = useCallback((err: unknown, fallback: string) => {
    if (err instanceof ApiError) {
      const suffix = err.requestId ? ` (request_id: ${err.requestId})` : '';
      setBannerError(`[${err.code}] ${err.message}${suffix}`);
    } else if (err instanceof Error) {
      setBannerError(err.message || fallback);
    } else {
      setBannerError(fallback);
    }
  }, []);

  const refreshHealth = useCallback(async () => {
    try {
      setHealth(await getHealth());
    } catch {
      setHealth('offline');
    }
  }, []);

  const refreshSessions = useCallback(
    async (filterAgent?: string) => {
      const targetFilter = filterAgent ?? agentFilterRef.current;
      const seq = ++sessionsLoadSeqRef.current;
      setSessionsLoading(true);
      try {
        const page = await listSessions({
          page: 1,
          limit: 50,
          agent: targetFilter || undefined,
        });
        if (seq !== sessionsLoadSeqRef.current) return;
        setSessions(page.items);
      } catch (err) {
        if (seq !== sessionsLoadSeqRef.current) return;
        reportError(err, '세션 목록을 불러오지 못했습니다.');
      } finally {
        if (seq === sessionsLoadSeqRef.current) {
          setSessionsLoading(false);
        }
      }
    },
    [reportError],
  );

  const loadSessionDetail = useCallback(
    async (session: SessionOut) => {
      const seq = ++sessionLoadSeqRef.current;
      setActiveSession(session);
      setLiveRun(null);
      setSelectedRunId(null);
      setRunsLoading(true);
      writeSessionIdToUrl(session.id);

      try {
        const page = await listSessionRuns(session.id, { page: 1, limit: 100 });
        if (seq !== sessionLoadSeqRef.current) return;
        const chronological = [...page.items].reverse();
        setRuns(chronological);
        const latest = chronological.at(-1);
        if (latest) {
          setSelectedRunId(latest.id);
        }
      } catch (err) {
        if (seq !== sessionLoadSeqRef.current) return;
        reportError(err, '세션 실행 기록을 불러오지 못했습니다.');
      } finally {
        if (seq === sessionLoadSeqRef.current) {
          setRunsLoading(false);
        }
      }
    },
    [reportError],
  );

  useEffect(() => {
    let cancelled = false;

    async function bootstrap() {
      const [healthRes, agentsRes, sessionsRes] = await Promise.allSettled([
        getHealth(),
        listAgents(),
        listSessions({ page: 1, limit: 50 }),
      ]);
      if (cancelled) return;

      setHealth(healthRes.status === 'fulfilled' ? healthRes.value : 'offline');

      if (agentsRes.status === 'fulfilled') {
        const list = agentsRes.value;
        setAgents(list);
        if (list[0]) {
          setDraftAgent(list[0].name);
          setDraftBackend(list[0].default_backend);
        }
      } else {
        reportError(agentsRes.reason, '에이전트 목록을 불러오지 못했습니다.');
      }

      if (sessionsRes.status === 'fulfilled') {
        setSessions(sessionsRes.value.items);
      }

      const initialSessionId = readSessionIdFromUrl();
      if (initialSessionId) {
        const bootSeq = sessionLoadSeqRef.current;
        try {
          const existing = await getSession(initialSessionId);
          if (!cancelled && sessionLoadSeqRef.current === bootSeq) {
            await loadSessionDetail(existing);
          }
        } catch {
          if (!cancelled && sessionLoadSeqRef.current === bootSeq) {
            writeSessionIdToUrl(null);
          }
        }
      }
    }

    void bootstrap();
    return () => {
      cancelled = true;
    };
  }, [loadSessionDetail, reportError]);

  const selectedRunStatus = useMemo(
    () => runs.find((r) => r.id === selectedRunId)?.status ?? null,
    [runs, selectedRunId],
  );

  useEffect(() => {
    const seq = ++eventLoadSeqRef.current;
    if (!inspectorOpen || !selectedRunId || selectedRunId === 'pending') {
      setInspectorLoading(false);
      return;
    }
    if (liveRunId && selectedRunId === liveRunId) {
      setInspectorLoading(false);
      return;
    }
    if (eventsByRunId[selectedRunId]) {
      setInspectorLoading(false);
      return;
    }

    setInspectorLoading(true);
    void listRunEvents(selectedRunId)
      .then((rows) => {
        if (seq !== eventLoadSeqRef.current) return;
        // Server persists events at run end; never cache an empty list while the run is still running.
        if (rows.length === 0 && selectedRunStatus === 'running') return;
        const normalized = normalizeStoredEvents(selectedRunId, rows);
        setEventsByRunId((prev) => ({ ...prev, [selectedRunId]: normalized }));
      })
      .catch((err) => {
        if (seq !== eventLoadSeqRef.current) return;
        reportError(err, '실행 이벤트를 불러오지 못했습니다.');
      })
      .finally(() => {
        if (seq === eventLoadSeqRef.current) {
          setInspectorLoading(false);
        }
      });

    return () => {
      eventLoadSeqRef.current += 1;
    };
  }, [eventsByRunId, inspectorOpen, liveRunId, reportError, selectedRunId, selectedRunStatus]);

  const handleSelectAgent = useCallback(
    (name: string) => {
      setDraftAgent(name);
      const spec = agents.find((a) => a.name === name);
      if (spec && !spec.backends.includes(draftBackend)) {
        setDraftBackend(spec.default_backend);
      }
    },
    [agents, draftBackend],
  );

  const handleNewSession = useCallback(() => {
    abortRef.current?.abort();
    abortRef.current = null;
    sessionLoadSeqRef.current += 1;
    setActiveSession(null);
    setRuns([]);
    setLiveRun(null);
    setReconciling(false);
    setSelectedRunId(null);
    setBannerError(null);
    writeSessionIdToUrl(null);
  }, []);

  const handleSelectSession = useCallback(
    (session: SessionOut) => {
      if (session.id === activeSession?.id) return;
      abortRef.current?.abort();
      abortRef.current = null;
      setReconciling(false);
      setBannerError(null);
      void loadSessionDetail(session);
    },
    [activeSession?.id, loadSessionDetail],
  );

  const handleDeleteSession = useCallback(
    async (sessionId: string) => {
      try {
        await deleteSession(sessionId);
        setSessions((prev) => prev.filter((s) => s.id !== sessionId));
        if (activeSession?.id === sessionId) {
          handleNewSession();
        }
      } catch (err) {
        reportError(err, '세션을 삭제하지 못했습니다.');
      }
    },
    [activeSession?.id, handleNewSession, reportError],
  );

  const handleChangeAgentFilter = useCallback(
    (agent: string) => {
      setAgentFilter(agent);
      void refreshSessions(agent);
    },
    [refreshSessions],
  );

  const handleStop = useCallback(() => {
    abortRef.current?.abort();
  }, []);

  // 새 메시지(input) 또는 멈춘 도구 호출에 대한 답(approvals)으로 run 을 시작한다
  const runTurn = useCallback(
    async (request: { input?: string; approvals?: Record<string, ApprovalAnswer> }) => {
      if (!effectiveAgentName || isStreaming || reconciling) return;
      const prompt = request.input ?? '';
      setBannerError(null);

      const controller = new AbortController();
      abortRef.current = controller;
      const runSeq = ++sessionLoadSeqRef.current;

      const currentSessionId = activeSession?.id ?? liveRun?.sessionId ?? null;
      const previousSelectedRunId = selectedRunId;
      const initialLive = createLiveRunState(prompt, 'pending', currentSessionId);
      setLiveRun(initialLive);
      setSelectedRunId('pending');

      let resolvedSessionId = currentSessionId;
      let resolvedRunId: string | null = null;
      let sawTerminalEvent = false;
      let streamAborted = false;
      const capturedEvents: AgentEvent[] = [];

      try {
        await streamAgentRun(
          effectiveAgentName,
          {
            input: request.input,
            approvals: request.approvals,
            session_id: currentSessionId,
            backend: currentSessionId ? undefined : effectiveBackend,
          },
          {
            signal: controller.signal,
            onHeaders: ({ sessionId, runId }) => {
              if (sessionId) {
                resolvedSessionId = sessionId;
              }
              if (runId) {
                resolvedRunId = runId;
              }
              if (sessionLoadSeqRef.current !== runSeq) return;
              if (sessionId) {
                writeSessionIdToUrl(sessionId);
              }
              if (runId) {
                setSelectedRunId(runId);
              }
              setLiveRun((prev) =>
                prev
                  ? {
                      ...prev,
                      runId: runId ?? prev.runId,
                      sessionId: sessionId ?? prev.sessionId,
                    }
                  : prev,
              );
            },
            onEvent: (event) => {
              if (event.type !== 'text.delta') {
                capturedEvents.push(event);
              }
              if (event.type === 'run.started') {
                resolvedSessionId = event.session_id;
              }
              if (event.type === 'run.completed' || event.type === 'run.failed') {
                sawTerminalEvent = true;
              }
              if (event.run_id) {
                resolvedRunId = event.run_id;
              }
              if (sessionLoadSeqRef.current !== runSeq) return;
              setLiveRun((prev) => (prev ? applyLiveEvent(prev, event) : prev));
            },
          },
        );
        if (!sawTerminalEvent && !controller.signal.aborted && sessionLoadSeqRef.current === runSeq) {
          setLiveRun((prev) =>
            prev
              ? {
                  ...prev,
                  status: 'failed',
                  errorCode: 'STREAM_INTERRUPTED',
                  errorMessage: '스트림이 종료 이벤트 없이 끊겼습니다.',
                }
              : prev,
          );
        }
      } catch (err) {
        streamAborted = controller.signal.aborted;
        if (sessionLoadSeqRef.current === runSeq) {
          if (streamAborted) {
            setLiveRun((prev) => (prev ? { ...prev, status: 'cancelled' } : prev));
          } else if (resolvedRunId) {
            const message =
              err instanceof Error && err.message
                ? err.message
                : '스트림 연결이 중단되었습니다.';
            setLiveRun((prev) =>
              prev
                ? {
                    ...prev,
                    status: 'failed',
                    errorCode: 'STREAM_INTERRUPTED',
                    errorMessage: message,
                  }
                : prev,
            );
            reportError(err, '에이전트 스트림 연결이 중단되었습니다.');
          } else {
            setLiveRun(null);
            setSelectedRunId(previousSelectedRunId);
            reportError(err, '에이전트 실행 요청에 실패했습니다.');
          }
        }
      } finally {
        if (abortRef.current === controller) {
          abortRef.current = null;
        }
      }

      if (resolvedRunId && sawTerminalEvent && capturedEvents.length > 0) {
        const finalRunId = resolvedRunId;
        setEventsByRunId((prev) => ({ ...prev, [finalRunId]: capturedEvents }));
      }

      if (resolvedSessionId) {
        if (sessionLoadSeqRef.current === runSeq) {
          setReconciling(true);
          try {
            // After abort or premature EOF, server backend cleanup (R4a) may still be running
            // before `_finish()` transitions the DB row out of `running`. Wait briefly so we do not
            // overwrite a cancelled/interrupted liveRun with a stale `running` row.
            let runFinalized = sawTerminalEvent;
            if (!runFinalized && resolvedRunId) {
              for (const delay of RECONCILE_POLL_DELAYS_MS) {
                await sleep(delay);
                if (sessionLoadSeqRef.current !== runSeq) break;
                try {
                  const latestRun = await getRun(resolvedRunId);
                  if (latestRun.status !== 'running') {
                    runFinalized = true;
                    break;
                  }
                } catch {
                  break;
                }
              }
            }

            if (sessionLoadSeqRef.current === runSeq) {
              await Promise.all([
                getSession(resolvedSessionId),
                listSessionRuns(resolvedSessionId, { page: 1, limit: 100 }),
              ])
                .then(([sessionInfo, runsPage]) => {
                  if (sessionLoadSeqRef.current !== runSeq) return;
                  setActiveSession(sessionInfo);
                  const chronological = [...runsPage.items].reverse();
                  const matchingRow = resolvedRunId
                    ? chronological.find((r) => r.id === resolvedRunId)
                    : null;
                  if (
                    matchingRow &&
                    matchingRow.status === 'running' &&
                    (streamAborted || !sawTerminalEvent)
                  ) {
                    setRuns(chronological.filter((r) => r.id !== resolvedRunId));
                  } else {
                    setRuns(chronological);
                    setLiveRun(null);
                    if (resolvedRunId) {
                      setSelectedRunId(resolvedRunId);
                    }
                  }
                })
                .catch(() => {});
            }
          } finally {
            if (sessionLoadSeqRef.current === runSeq) {
              setReconciling(false);
            }
          }
        }
        void refreshSessions();
      }
    },
    [
      activeSession?.id,
      effectiveAgentName,
      effectiveBackend,
      isStreaming,
      liveRun?.sessionId,
      reconciling,
      refreshSessions,
      reportError,
      selectedRunId,
    ],
  );

  const handleSend = useCallback((prompt: string) => runTurn({ input: prompt }), [runTurn]);

  // 마지막 run 이 승인을 기다리며 멈췄으면 그 run 의 이벤트에서 대기 중인 호출을 꺼낸다
  const latestRun = runs.at(-1) ?? null;
  const awaitingRunId =
    !liveRun && latestRun?.stop_reason === 'approval_required' ? latestRun.id : null;
  const awaitingEvents = awaitingRunId ? eventsByRunId[awaitingRunId] : undefined;
  useEffect(() => {
    if (!awaitingRunId || awaitingEvents) return;
    let cancelled = false;
    listRunEvents(awaitingRunId)
      .then((rows) => {
        if (cancelled) return;
        const events = normalizeStoredEvents(awaitingRunId, rows);
        setEventsByRunId((prev) => ({ ...prev, [awaitingRunId]: events }));
      })
      .catch((err: unknown) => reportError(err, '승인 대기 정보를 불러오지 못했습니다.'));
    return () => {
      cancelled = true;
    };
  }, [awaitingEvents, awaitingRunId, reportError]);
  const pendingApprovals = useMemo(
    () => (awaitingEvents ? waitingApprovals(awaitingEvents) : []),
    [awaitingEvents],
  );

  const selectedAgent = useMemo(
    () => agents.find((a) => a.name === effectiveAgentName) ?? agents[0] ?? null,
    [agents, effectiveAgentName],
  );

  const errorMessagesByRunId = useMemo(() => {
    const map: Record<string, string> = {};
    for (const [runId, events] of Object.entries(eventsByRunId)) {
      const msg = extractFailureMessage(events);
      if (msg) {
        map[runId] = msg;
      }
    }
    return map;
  }, [eventsByRunId]);

  const liveRunEvents = liveRun?.events ?? null;
  const liveRunStatus = liveRun?.status;
  const liveRunErrorCode = liveRun?.errorCode ?? null;
  const liveRunErrorMessage = liveRun?.errorMessage ?? null;

  const liveInspection = useMemo(() => {
    if (!liveRunId || !liveRunEvents) return null;
    return buildRunInspection(liveRunId, liveRunEvents, null, {
      status: liveRunStatus,
      errorCode: liveRunErrorCode,
      errorMessage: liveRunErrorMessage,
    });
  }, [liveRunId, liveRunEvents, liveRunStatus, liveRunErrorCode, liveRunErrorMessage]);

  const activeInspection = useMemo(() => {
    if (!selectedRunId) return null;
    if (liveRunId && selectedRunId === liveRunId) {
      return liveInspection;
    }
    const runMeta = runs.find((r) => r.id === selectedRunId) ?? null;
    const storedEvents = eventsByRunId[selectedRunId] ?? [];
    if (!runMeta && storedEvents.length === 0) return null;
    return buildRunInspection(selectedRunId, storedEvents, runMeta);
  }, [eventsByRunId, liveInspection, liveRunId, runs, selectedRunId]);

  const handleSelectRunForInspect = useCallback((runId: string) => {
    setSelectedRunId(runId);
    setInspectorOpen(true);
  }, []);

  return (
    <div className="flex h-dvh w-full overflow-hidden bg-zinc-950 text-zinc-100">
      <SessionSidebar
        sessions={sessions}
        agents={agents}
        activeSessionId={activeSession?.id ?? null}
        streamingSessionId={isStreaming ? (liveRun?.sessionId ?? activeSession?.id ?? null) : null}
        agentFilter={agentFilter}
        loading={sessionsLoading}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onNewSession={handleNewSession}
        onSelectSession={handleSelectSession}
        onDeleteSession={handleDeleteSession}
        onChangeAgentFilter={handleChangeAgentFilter}
        onRefresh={() => void refreshSessions()}
      />

      <div className="flex min-w-0 flex-1 flex-col">
        <HeaderBar
          agents={agents}
          selectedAgentName={effectiveAgentName}
          selectedBackend={effectiveBackend}
          activeSession={activeSession}
          isStreaming={isStreaming}
          health={health}
          inspectorOpen={inspectorOpen}
          onSelectAgent={handleSelectAgent}
          onSelectBackend={setDraftBackend}
          onRefreshHealth={() => void refreshHealth()}
          onToggleSidebar={() => setMobileSidebarOpen((v) => !v)}
          onToggleInspector={() => setInspectorOpen((v) => !v)}
        />

        {bannerError ? (
          <div className="flex items-center justify-between gap-3 border-b border-red-500/30 bg-red-500/10 px-4 py-2 text-xs text-red-200">
            <div className="flex items-center gap-2">
              <AlertCircle className="h-4 w-4 shrink-0 text-red-400" />
              <span>{bannerError}</span>
            </div>
            <button
              type="button"
              onClick={() => setBannerError(null)}
              className="rounded p-0.5 text-red-300 transition hover:bg-red-500/20"
              aria-label="오류 메시지 닫기"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        ) : null}

        <div className="flex min-h-0 flex-1 overflow-hidden">
          <main className="flex min-w-0 flex-1 flex-col">
            <ChatTimeline
              agent={selectedAgent}
              runs={runs}
              liveRun={liveRun}
              liveInspection={liveInspection}
              loadingRuns={runsLoading}
              selectedRunId={selectedRunId}
              errorMessagesByRunId={errorMessagesByRunId}
              onSelectRun={handleSelectRunForInspect}
              onPickPrompt={(prompt) => void handleSend(prompt)}
            />

            {pendingApprovals.length > 0 ? (
              <ApprovalPanel
                key={awaitingRunId}
                approvals={pendingApprovals}
                disabled={isStreaming || reconciling}
                onSubmit={(approvals) => void runTurn({ approvals })}
              />
            ) : null}

            <Composer
              disabled={!effectiveAgentName || reconciling}
              isStreaming={isStreaming}
              agentName={effectiveAgentName}
              onSend={(prompt) => void handleSend(prompt)}
              onStop={handleStop}
            />
          </main>

          <ExecutionInspector
            open={inspectorOpen}
            loading={inspectorLoading}
            inspection={activeInspection}
            onClose={() => setInspectorOpen(false)}
          />
        </div>
      </div>
    </div>
  );
}
