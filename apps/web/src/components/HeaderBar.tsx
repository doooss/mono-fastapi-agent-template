import { Activity, Bot, Lock, Menu, PanelRight, RefreshCw } from 'lucide-react';

import { backendLabel } from '../lib/format';
import type { AgentOut, HealthOut, SessionOut } from '../lib/types';

interface HeaderBarProps {
  agents: AgentOut[];
  selectedAgentName: string;
  selectedBackend: string;
  activeSession: SessionOut | null;
  isStreaming: boolean;
  health: HealthOut | 'loading' | 'offline';
  inspectorOpen: boolean;
  onSelectAgent: (name: string) => void;
  onSelectBackend: (backend: string) => void;
  onRefreshHealth: () => void;
  onToggleSidebar: () => void;
  onToggleInspector: () => void;
}

export function HeaderBar({
  agents,
  selectedAgentName,
  selectedBackend,
  activeSession,
  isStreaming,
  health,
  inspectorOpen,
  onSelectAgent,
  onSelectBackend,
  onRefreshHealth,
  onToggleSidebar,
  onToggleInspector,
}: HeaderBarProps) {
  const currentAgent = agents.find((a) => a.name === selectedAgentName) ?? agents[0] ?? null;
  const sessionLocked = activeSession !== null;
  const baseBackends = currentAgent?.backends ?? ['messages', 'agent_sdk', 'managed'];
  const availableBackends =
    sessionLocked && selectedBackend && !baseBackends.includes(selectedBackend)
      ? [...baseBackends, selectedBackend]
      : baseBackends;
  const agentOptions =
    sessionLocked && selectedAgentName && !agents.some((a) => a.name === selectedAgentName)
      ? [...agents.map((a) => a.name), selectedAgentName]
      : agents.map((a) => a.name);

  return (
    <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-zinc-800/80 bg-zinc-950/90 px-3 backdrop-blur sm:px-4">
      <div className="flex min-w-0 items-center gap-2 sm:gap-3">
        <button
          type="button"
          onClick={onToggleSidebar}
          className="inline-flex h-8 w-8 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-zinc-300 transition hover:bg-zinc-800 hover:text-zinc-100 lg:hidden"
          aria-label="세션 목록 열기"
        >
          <Menu className="h-4 w-4" />
        </button>

        <div className="flex items-center gap-2">
          <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-blue-500/15 text-blue-400 ring-1 ring-blue-500/30">
            <Bot className="h-4 w-4" />
          </div>

          <label className="sr-only" htmlFor="agent-select">
            에이전트 선택
          </label>
          <select
            id="agent-select"
            value={selectedAgentName}
            disabled={sessionLocked || isStreaming || agents.length === 0}
            onChange={(e) => onSelectAgent(e.target.value)}
            title={sessionLocked ? '세션은 처음 시작한 에이전트에 고정됩니다.' : '에이전트 선택'}
            className="h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 text-xs font-medium text-zinc-100 outline-none transition focus:border-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {agentOptions.length === 0 ? (
              <option value="">에이전트 없음</option>
            ) : (
              agentOptions.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))
            )}
          </select>
        </div>

        <div className="flex items-center gap-1.5">
          <label className="sr-only" htmlFor="backend-select">
            백엔드 선택
          </label>
          <select
            id="backend-select"
            value={selectedBackend}
            disabled={sessionLocked || isStreaming}
            onChange={(e) => onSelectBackend(e.target.value)}
            title={
              sessionLocked
                ? '세션은 처음 시작한 백엔드에 고정됩니다 (R1).'
                : '실행 백엔드 선택'
            }
            className="h-8 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 text-xs text-zinc-200 outline-none transition focus:border-blue-500 disabled:cursor-not-allowed disabled:opacity-60"
          >
            {availableBackends.map((backend) => (
              <option key={backend} value={backend}>
                {backendLabel(backend)}
              </option>
            ))}
          </select>
          {sessionLocked ? (
            <span
              title="이 세션은 시작 백엔드와 에이전트에 고정되어 있습니다."
              className="hidden items-center gap-1 rounded-md bg-zinc-900 px-1.5 py-1 text-[11px] text-zinc-500 sm:inline-flex"
            >
              <Lock className="h-3 w-3" />
              고정됨
            </span>
          ) : null}
        </div>
      </div>

      <div className="flex items-center gap-2">
        <button
          type="button"
          onClick={onRefreshHealth}
          title="API 서버 상태 새로고침 (/v1/health)"
          className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900/80 px-2.5 text-xs text-zinc-300 transition hover:bg-zinc-800"
        >
          <span
            className={`h-2 w-2 rounded-full ${
              health === 'offline'
                ? 'bg-red-500'
                : health !== 'loading' && health.db === 'up'
                  ? 'bg-emerald-400'
                  : 'bg-amber-400'
            }`}
          />
          <span className="hidden sm:inline">
            {health === 'offline'
              ? 'API 오프라인'
              : health === 'loading'
                ? '확인 중'
                : `API v${health.version}`}
          </span>
          <RefreshCw className="h-3 w-3 text-zinc-500" />
        </button>

        <button
          type="button"
          onClick={onToggleInspector}
          className={`inline-flex h-8 items-center gap-1.5 rounded-lg border px-2.5 text-xs font-medium transition ${
            inspectorOpen
              ? 'border-blue-500/50 bg-blue-500/15 text-blue-300'
              : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:bg-zinc-800'
          }`}
        >
          <Activity className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">인스펙터</span>
          <PanelRight className="h-3.5 w-3.5" />
        </button>
      </div>
    </header>
  );
}
