import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  GitBranch,
  Layers,
  Loader2,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import { useState } from 'react';

import { backendLabel, formatDuration, formatTokens, statusLabel } from '../lib/format';
import type { RunInspection, SubagentActivity, ToolActivity } from '../lib/timeline';
import type { ToolPermission } from '../lib/types';

interface ExecutionInspectorProps {
  open: boolean;
  loading: boolean;
  inspection: RunInspection | null;
  onClose: () => void;
}

// 권한 판정으로 실행되지 않은 호출 — 시간 대신 이유를 보인다
const PERMISSION_LABELS: Record<Exclude<ToolPermission, 'allow' | 'approved'>, string> = {
  ask: '승인 필요 · 실행 안 됨',
  human_only: '사람 승인 필요 · 실행 안 됨',
  deny: '거부됨',
};

function ToolCard({ tool }: { tool: ToolActivity }) {
  const [expanded, setExpanded] = useState(false);

  return (
    <div className="rounded-lg border border-zinc-800 bg-zinc-900/60">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-xs"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
        )}
        <Wrench
          className={`h-3.5 w-3.5 shrink-0 ${
            tool.status === 'error'
              ? 'text-red-400'
              : tool.status === 'running'
                ? 'text-blue-400'
                : 'text-emerald-400'
          }`}
        />
        <span className="truncate font-mono font-medium text-zinc-200">{tool.name}</span>
        <span className="ml-auto shrink-0 font-mono text-[10px] text-zinc-500">
          {tool.permission !== 'allow' && tool.permission !== 'approved'
            ? PERMISSION_LABELS[tool.permission]
            : tool.status === 'running'
              ? '실행 중'
              : formatDuration(tool.durationMs)}
        </span>
      </button>

      {expanded ? (
        <div className="space-y-2 border-t border-zinc-800/80 px-2.5 py-2 text-[11px]">
          <div className="font-mono text-[10px] text-zinc-500">agent: {tool.agent}</div>
          <div>
            <div className="mb-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">
              Input
            </div>
            <pre className="max-h-40 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] text-zinc-300">
              {JSON.stringify(tool.input, null, 2)}
            </pre>
          </div>
          {tool.output !== null ? (
            <div>
              <div className="mb-1 flex items-center gap-1.5 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">
                <span>Output</span>
                {tool.isError ? (
                  <span className="rounded bg-red-500/20 px-1 text-red-300">error</span>
                ) : null}
              </div>
              <pre className="max-h-48 overflow-auto rounded bg-zinc-950 p-2 font-mono text-[11px] whitespace-pre-wrap text-zinc-300">
                {tool.output}
              </pre>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SubagentCard({
  subagent,
  childTurnCount,
}: {
  subagent: SubagentActivity;
  childTurnCount: number;
}) {
  const [expanded, setExpanded] = useState(true);

  return (
    <div className="rounded-lg border border-violet-500/25 bg-violet-500/5">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        className="flex w-full items-center gap-2 px-2.5 py-2 text-left text-xs"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-zinc-500" />
        )}
        <GitBranch className="h-3.5 w-3.5 shrink-0 text-violet-400" />
        <span className="truncate font-mono font-medium text-violet-200">{subagent.name}</span>
        <span className="ml-auto shrink-0 font-mono text-[10px] text-zinc-400">
          {subagent.status === 'running' ? '실행 중' : formatDuration(subagent.durationMs)}
        </span>
      </button>

      {expanded ? (
        <div className="space-y-2 border-t border-violet-500/20 px-2.5 py-2 text-[11px]">
          <div className="flex items-center justify-between font-mono text-[10px] text-zinc-500">
            <span className="truncate">{subagent.childAgentPath}</span>
            {childTurnCount > 0 ? <span className="shrink-0">{childTurnCount}턴</span> : null}
          </div>
          <div>
            <div className="mb-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">
              Task
            </div>
            <div className="rounded bg-zinc-950/90 p-2 text-zinc-300 whitespace-pre-wrap">
              {subagent.task}
            </div>
          </div>
          {subagent.output !== null ? (
            <div>
              <div className="mb-1 text-[10px] font-semibold tracking-wide text-zinc-500 uppercase">
                Output
              </div>
              <div className="max-h-40 overflow-auto rounded bg-zinc-950/90 p-2 text-zinc-300 whitespace-pre-wrap">
                {subagent.output}
              </div>
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

export function ExecutionInspector({
  open,
  loading,
  inspection,
  onClose,
}: ExecutionInspectorProps) {
  const [tab, setTab] = useState<'timeline' | 'raw'>('timeline');

  if (!open) return null;

  const panel = (
    <aside className="flex h-full w-full max-w-sm flex-col border-l border-zinc-800/80 bg-zinc-950 xl:w-96">
      <div className="flex h-14 shrink-0 items-center justify-between border-b border-zinc-800/80 px-3.5">
        <div className="flex items-center gap-2">
          <Activity className="h-4 w-4 text-blue-400" />
          <span className="text-xs font-semibold text-zinc-100">실행 인스펙터</span>
        </div>
        <button
          type="button"
          onClick={onClose}
          className="inline-flex h-7 w-7 items-center justify-center rounded-md text-zinc-400 transition hover:bg-zinc-900 hover:text-zinc-100"
          aria-label="인스펙터 닫기"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {loading ? (
        <div className="flex flex-1 items-center justify-center text-xs text-zinc-400">
          <Loader2 className="mr-2 h-4 w-4 animate-spin" />
          이벤트 불러오는 중...
        </div>
      ) : !inspection ? (
        <div className="flex flex-1 flex-col items-center justify-center px-6 text-center">
          <Sparkles className="mb-2 h-6 w-6 text-zinc-700" />
          <p className="text-xs font-medium text-zinc-400">선택된 실행이 없습니다</p>
          <p className="mt-1 text-[11px] text-zinc-500">
            응답 아래 &lsquo;실행 상세&rsquo;를 누르면 턴, 도구, 서브에이전트, 토큰 사용량을 볼 수 있습니다.
          </p>
        </div>
      ) : (
        <div className="flex flex-1 flex-col overflow-hidden">
          <div className="space-y-3 border-b border-zinc-800/80 p-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <div className="truncate font-mono text-[11px] text-zinc-400">
                  {inspection.runId}
                </div>
                <div className="mt-0.5 text-xs font-medium text-zinc-200">
                  {inspection.backend ? backendLabel(inspection.backend) : '실행 기록'}
                  {inspection.model ? ` · ${inspection.model}` : ''}
                </div>
              </div>
              <span
                className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-medium ${
                  inspection.status === 'completed'
                    ? 'bg-emerald-500/15 text-emerald-300'
                    : inspection.status === 'failed'
                      ? 'bg-red-500/15 text-red-300'
                      : inspection.status === 'cancelled'
                        ? 'bg-amber-500/15 text-amber-300'
                        : 'bg-blue-500/15 text-blue-300'
                }`}
              >
                {inspection.status === 'running' ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : inspection.status === 'failed' ? (
                  <AlertCircle className="h-3 w-3" />
                ) : (
                  <CheckCircle2 className="h-3 w-3" />
                )}
                {statusLabel(inspection.status)}
              </span>
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2">
                <div className="text-[10px] text-zinc-500">Input / Output</div>
                <div className="mt-0.5 font-mono text-xs text-zinc-100">
                  {formatTokens(inspection.usage.input_tokens, inspection.usage.partial)} /{' '}
                  {formatTokens(inspection.usage.output_tokens, inspection.usage.partial)}
                </div>
              </div>
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2">
                <div className="text-[10px] text-zinc-500">Cache Read / Write</div>
                <div className="mt-0.5 font-mono text-xs text-zinc-100">
                  {formatTokens(inspection.usage.cache_read_tokens, inspection.usage.partial)} /{' '}
                  {formatTokens(inspection.usage.cache_write_tokens, inspection.usage.partial)}
                </div>
              </div>
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2">
                <div className="flex items-center gap-1 text-[10px] text-zinc-500">
                  <Layers className="h-3 w-3" />
                  턴 / 종료 사유
                </div>
                <div className="mt-0.5 font-mono text-xs text-zinc-100">
                  {inspection.turnsCount} · {inspection.stopReason ?? '—'}
                </div>
              </div>
              <div className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 p-2">
                <div className="flex items-center gap-1 text-[10px] text-zinc-500">
                  <Clock className="h-3 w-3" />
                  소요 시간
                </div>
                <div className="mt-0.5 font-mono text-xs text-zinc-100">
                  {formatDuration(inspection.durationMs)}
                </div>
              </div>
            </div>

            {inspection.errorCode || inspection.errorMessage ? (
              <div className="flex items-start gap-2 rounded-lg border border-red-500/30 bg-red-500/10 px-2.5 py-2 text-xs text-red-200">
                <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-400" />
                <div className="min-w-0 space-y-0.5">
                  {inspection.errorCode ? (
                    <div className="font-mono text-[11px] font-semibold text-red-300">
                      {inspection.errorCode}
                    </div>
                  ) : null}
                  {inspection.errorMessage ? (
                    <div className="text-[11px] text-red-200/90 break-words">
                      {inspection.errorMessage}
                    </div>
                  ) : null}
                </div>
              </div>
            ) : null}

            <div className="flex rounded-lg border border-zinc-800 bg-zinc-900/80 p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setTab('timeline')}
                className={`flex-1 rounded-md py-1 font-medium transition ${
                  tab === 'timeline'
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                타임라인
              </button>
              <button
                type="button"
                onClick={() => setTab('raw')}
                className={`flex-1 rounded-md py-1 font-medium transition ${
                  tab === 'raw'
                    ? 'bg-zinc-800 text-zinc-100'
                    : 'text-zinc-400 hover:text-zinc-200'
                }`}
              >
                원본 이벤트 ({inspection.events.length})
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-3.5">
            {tab === 'timeline' ? (
              <div className="space-y-4">
                {inspection.contextNotices.length > 0 ? (
                  <section className="space-y-1.5">
                    <h3 className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
                      컨텍스트 이벤트
                    </h3>
                    {inspection.contextNotices.map((notice) => (
                      <div
                        key={notice.seq}
                        className="rounded-lg border border-amber-500/25 bg-amber-500/10 px-2.5 py-2 text-xs text-amber-200"
                      >
                        {notice.detail}
                      </div>
                    ))}
                  </section>
                ) : null}

                {inspection.subagents.length > 0 ? (
                  <section className="space-y-2">
                    <h3 className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
                      서브에이전트 ({inspection.subagents.length})
                    </h3>
                    {inspection.subagents.map((sub) => (
                      <SubagentCard
                        key={`${sub.parentAgent}:${sub.callId}`}
                        subagent={sub}
                        childTurnCount={
                          inspection.turns.filter((t) => t.agent === sub.childAgentPath).length
                        }
                      />
                    ))}
                  </section>
                ) : null}

                {inspection.tools.length > 0 ? (
                  <section className="space-y-2">
                    <h3 className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
                      도구 호출 ({inspection.tools.length})
                    </h3>
                    {inspection.tools.map((tool) => (
                      <ToolCard key={`${tool.agent}:${tool.callId}`} tool={tool} />
                    ))}
                  </section>
                ) : null}

                <section className="space-y-2">
                  <h3 className="text-[11px] font-semibold tracking-wide text-zinc-500 uppercase">
                    모델 턴 ({inspection.turns.length})
                  </h3>
                  {inspection.turns.length === 0 ? (
                    <p className="text-xs text-zinc-500">기록된 턴 이벤트가 없습니다.</p>
                  ) : (
                    inspection.turns.map((turn) => (
                      <div
                        key={`${turn.agent}:${turn.turn}:${turn.seq}`}
                        className="rounded-lg border border-zinc-800/80 bg-zinc-900/50 px-2.5 py-2 text-xs"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="truncate font-mono text-[11px] text-zinc-200">
                            {turn.agent} · #{turn.turn}
                            {turn.attempt > 1 ? (
                              <span
                                className="ml-1.5 text-amber-300/80"
                                title="앞선 시도가 끝나지 못해 다시 요청했습니다. 그 시도의 텍스트는 버렸습니다."
                              >
                                재시도 {turn.attempt - 1}
                              </span>
                            ) : null}
                          </span>
                          <span className="shrink-0 font-mono text-[10px] text-zinc-400">
                            {turn.stopReason ?? (turn.status === 'running' ? 'running' : '—')}
                          </span>
                        </div>
                        {turn.usage ? (
                          <div className="mt-1 flex flex-wrap gap-x-2.5 gap-y-0.5 font-mono text-[10px] text-zinc-500">
                            <span>in {formatTokens(turn.usage.input_tokens)}</span>
                            <span>out {formatTokens(turn.usage.output_tokens)}</span>
                            {turn.usage.context_tokens != null ? (
                              <span>ctx {formatTokens(turn.usage.context_tokens)}</span>
                            ) : null}
                          </div>
                        ) : null}
                      </div>
                    ))
                  )}
                </section>
              </div>
            ) : (
              <div className="space-y-2">
                {inspection.events.length === 0 ? (
                  <p className="text-xs text-zinc-500">기록된 이벤트가 없습니다.</p>
                ) : (
                  inspection.events.map((event) => (
                    <div
                      key={`${event.seq}-${event.type}`}
                      className="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-2 text-[11px]"
                    >
                      <div className="mb-1 flex items-center justify-between font-mono text-[10px]">
                        <span className="font-semibold text-blue-300">
                          #{event.seq} {event.type}
                        </span>
                        <span className="truncate text-zinc-500">{event.agent}</span>
                      </div>
                      <pre className="max-h-36 overflow-auto rounded bg-zinc-950 p-1.5 font-mono text-[10px] text-zinc-300">
                        {JSON.stringify(event, null, 2)}
                      </pre>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </aside>
  );

  return (
    <>
      <div className="hidden xl:block">{panel}</div>
      <div className="fixed inset-0 z-40 flex justify-end xl:hidden">
        <button
          type="button"
          aria-label="인스펙터 배경 닫기"
          onClick={onClose}
          className="flex-1 bg-black/60 backdrop-blur-xs"
        />
        <div className="relative z-10 h-full w-full max-w-sm">{panel}</div>
      </div>
    </>
  );
}
