import { Check, MessageSquare, Plus, RefreshCw, Server, Trash2, X } from 'lucide-react';
import { useState } from 'react';

import { resolveApiBaseUrl } from '../lib/api';
import { formatRelativeTime } from '../lib/format';
import type { AgentOut, SessionOut } from '../lib/types';

interface SessionSidebarProps {
  sessions: SessionOut[];
  agents: AgentOut[];
  activeSessionId: string | null;
  streamingSessionId: string | null;
  agentFilter: string;
  loading: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onNewSession: () => void;
  onSelectSession: (session: SessionOut) => void;
  onDeleteSession: (sessionId: string) => Promise<void>;
  onChangeAgentFilter: (agent: string) => void;
  onRefresh: () => void;
}

export function SessionSidebar({
  sessions,
  agents,
  activeSessionId,
  streamingSessionId,
  agentFilter,
  loading,
  mobileOpen,
  onCloseMobile,
  onNewSession,
  onSelectSession,
  onDeleteSession,
  onChangeAgentFilter,
  onRefresh,
}: SessionSidebarProps) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [deletingId, setDeletingId] = useState<string | null>(null);

  const apiOrigin = resolveApiBaseUrl() || 'same-origin /v1';

  const handleConfirmDelete = async (sessionId: string) => {
    setDeletingId(sessionId);
    try {
      await onDeleteSession(sessionId);
      setConfirmDeleteId(null);
    } finally {
      setDeletingId(null);
    }
  };

  const sidebarBody = (
    <aside className="flex h-full w-72 flex-col border-r border-zinc-800/80 bg-zinc-950">
      <div className="flex h-14 items-center justify-between border-b border-zinc-800/80 px-3">
        <div className="flex items-center gap-2">
          <span className="text-sm font-semibold tracking-tight text-zinc-100">
            Agent Workspace
          </span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={onRefresh}
            disabled={loading}
            title="세션 목록 새로고침"
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-900 hover:text-zinc-100 disabled:opacity-50"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={onCloseMobile}
            className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-900 hover:text-zinc-100 lg:hidden"
            aria-label="사이드바 닫기"
          >
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      <div className="space-y-2 border-b border-zinc-800/60 p-3">
        <button
          type="button"
          onClick={() => {
            onNewSession();
            onCloseMobile();
          }}
          className="flex w-full items-center justify-center gap-2 rounded-lg bg-zinc-100 px-3 py-2 text-xs font-semibold text-zinc-950 transition hover:bg-white"
        >
          <Plus className="h-4 w-4" />
          새 대화
        </button>

        {agents.length > 1 ? (
          <div className="flex flex-wrap gap-1 pt-1">
            <button
              type="button"
              onClick={() => onChangeAgentFilter('')}
              className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                agentFilter === ''
                  ? 'bg-zinc-800 text-zinc-100'
                  : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
              }`}
            >
              전체
            </button>
            {agents.map((agent) => (
              <button
                key={agent.name}
                type="button"
                onClick={() => onChangeAgentFilter(agent.name)}
                className={`rounded-md px-2 py-0.5 text-[11px] transition ${
                  agentFilter === agent.name
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200'
                }`}
              >
                {agent.name}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      <div className="flex-1 overflow-y-auto p-2">
        {sessions.length === 0 ? (
          <div className="flex flex-col items-center justify-center px-4 py-12 text-center">
            <MessageSquare className="mb-2 h-6 w-6 text-zinc-700" />
            <p className="text-xs font-medium text-zinc-400">저장된 세션이 없습니다</p>
            <p className="mt-1 text-[11px] text-zinc-500">
              메시지를 보내면 서버 DB 에 세션이 기록됩니다.
            </p>
          </div>
        ) : (
          <ul className="space-y-1">
            {sessions.map((session) => {
              const isActive = session.id === activeSessionId;
              const isStreamingThis = session.id === streamingSessionId;
              const isConfirming = confirmDeleteId === session.id;
              const isDeleting = deletingId === session.id;

              return (
                <li
                  key={session.id}
                  className={`group relative rounded-lg border transition ${
                    isActive
                      ? 'border-zinc-700 bg-zinc-900/90'
                      : 'border-transparent hover:border-zinc-800/80 hover:bg-zinc-900/50'
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => {
                      setConfirmDeleteId(null);
                      onSelectSession(session);
                      onCloseMobile();
                    }}
                    className="w-full px-2.5 py-2 pr-14 text-left"
                  >
                    <div className="truncate text-xs font-medium text-zinc-100">
                      {session.title}
                    </div>
                    <div className="mt-1 flex items-center gap-1.5 text-[11px] text-zinc-500">
                      <span className="rounded bg-zinc-800/80 px-1.5 py-0.25 font-mono text-[10px] text-zinc-300">
                        {session.backend}
                      </span>
                      <span className="truncate">{session.agent}</span>
                      <span>·</span>
                      <span className="shrink-0">{formatRelativeTime(session.updated_at)}</span>
                    </div>
                  </button>

                  <div className="absolute top-2 right-2 flex items-center gap-0.5">
                    {isConfirming ? (
                      <>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => void handleConfirmDelete(session.id)}
                          title="세션 삭제 확인"
                          className="inline-flex h-6 w-6 items-center justify-center rounded bg-red-500/20 text-red-400 transition hover:bg-red-500/30 disabled:opacity-50"
                        >
                          <Check className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={isDeleting}
                          onClick={() => setConfirmDeleteId(null)}
                          title="취소"
                          className="inline-flex h-6 w-6 items-center justify-center rounded bg-zinc-800 text-zinc-400 transition hover:text-zinc-200"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={isStreamingThis}
                        onClick={() => setConfirmDeleteId(session.id)}
                        title={
                          isStreamingThis
                            ? '실행 중인 세션은 삭제할 수 없습니다.'
                            : '세션 삭제'
                        }
                        className="inline-flex h-6 w-6 items-center justify-center rounded text-zinc-500 opacity-0 transition hover:bg-zinc-800 hover:text-red-400 group-hover:opacity-100 focus:opacity-100 disabled:cursor-not-allowed disabled:opacity-30"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="border-t border-zinc-800/80 px-3 py-2.5 text-[11px] text-zinc-500">
        <div className="flex items-center gap-1.5 truncate">
          <Server className="h-3.5 w-3.5 shrink-0 text-zinc-600" />
          <span className="truncate font-mono">{apiOrigin}</span>
        </div>
      </div>
    </aside>
  );

  return (
    <>
      <div className="hidden lg:block">{sidebarBody}</div>
      {mobileOpen ? (
        <div className="fixed inset-0 z-40 flex lg:hidden">
          <div className="relative z-10 h-full">{sidebarBody}</div>
          <button
            type="button"
            aria-label="배경 닫기"
            onClick={onCloseMobile}
            className="flex-1 bg-black/60 backdrop-blur-xs"
          />
        </div>
      ) : null}
    </>
  );
}
