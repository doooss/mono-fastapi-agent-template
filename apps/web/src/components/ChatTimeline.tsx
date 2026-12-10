import {
  AlertCircle,
  Bot,
  CheckCircle2,
  Clock,
  Cpu,
  GitBranch,
  Layers,
  Loader2,
  Sparkles,
  Wrench,
  XCircle,
} from 'lucide-react';
import { useEffect, useRef } from 'react';

import { formatDuration, formatTokens, statusLabel } from '../lib/format';
import type { LiveRunState, RunInspection } from '../lib/timeline';
import type { AgentOut, RunOut, RunStatus } from '../lib/types';
import { MarkdownContent } from './MarkdownContent';

const STARTER_PROMPTS = [
  '이 서비스의 구조와 세 가지 에이전트 백엔드 차이를 간단히 설명해줘.',
  '복잡한 주제를 researcher 서브에이전트에게 위임해서 핵심만 정리해줘.',
  'FastAPI SSE 스트리밍에서 연결이 끊겼을 때 어떤 동작을 하는지 알려줘.',
];

interface ChatTimelineProps {
  agent: AgentOut | null;
  runs: RunOut[];
  liveRun: LiveRunState | null;
  liveInspection: RunInspection | null;
  loadingRuns: boolean;
  selectedRunId: string | null;
  errorMessagesByRunId: Record<string, string>;
  onSelectRun: (runId: string) => void;
  onPickPrompt: (prompt: string) => void;
}

function liveActivityHint(liveRun: LiveRunState): string {
  const last = liveRun.events.at(-1);
  if (!last) return '서버에 실행 요청을 보내는 중...';
  switch (last.type) {
    case 'run.started':
      return `${last.backend} (${last.model}) 시작됨`;
    case 'turn.started':
      return last.agent === 'main'
        ? `턴 ${last.turn} 응답 생성 중...`
        : `${last.agent} 턴 ${last.turn} 실행 중...`;
    case 'tool.call':
      return `도구 ${last.name} 실행 중...`;
    case 'tool.result':
      return `도구 ${last.name} 완료 (${last.duration_ms}ms)`;
    case 'subagent.started':
      return `서브에이전트 ${last.name} 위임 중...`;
    case 'subagent.completed':
      return `서브에이전트 ${last.name} 완료 (${last.duration_ms}ms)`;
    case 'context.compacted':
      return '대화 컨텍스트 압축됨';
    case 'context.edited':
      return '오래된 도구 결과 정리됨';
    default:
      return '응답 생성 중...';
  }
}

function StatusIcon({ status }: { status: RunStatus }) {
  switch (status) {
    case 'running':
      return <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />;
    case 'completed':
      return <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />;
    case 'failed':
      return <AlertCircle className="h-3.5 w-3.5 text-red-400" />;
    case 'cancelled':
      return <XCircle className="h-3.5 w-3.5 text-amber-400" />;
  }
}

function RunCard({
  runId,
  prompt,
  output,
  status,
  turns,
  inputTokens,
  outputTokens,
  usagePartial,
  durationMs,
  errorCode,
  errorMessage,
  stopReason,
  liveHint,
  selected,
  onSelect,
}: {
  runId: string;
  prompt: string;
  output: string;
  status: RunStatus;
  turns: number;
  inputTokens: number | null;
  outputTokens: number | null;
  usagePartial: boolean;
  durationMs: number | null;
  errorCode: string | null;
  errorMessage: string | null;
  stopReason: string | null;
  liveHint?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <div className="space-y-4">
      {prompt ? (
        <div className="flex justify-end">
          <div className="max-w-[85%] rounded-2xl rounded-tr-sm border border-zinc-800 bg-zinc-900 px-4 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-zinc-100">
            {prompt}
          </div>
        </div>
      ) : (
        // 새 메시지 없이 승인 응답으로 이어 간 run
        <div className="text-right text-[11px] text-zinc-500">도구 호출 승인에 답하고 이어서 실행</div>
      )}

      <div className="flex items-start gap-3">
        <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-blue-400">
          <Bot className="h-4 w-4" />
        </div>

        <div className="min-w-0 flex-1 space-y-2.5">
          {output ? (
            <div className="rounded-2xl rounded-tl-sm border border-zinc-800/80 bg-zinc-900/40 px-4 py-3">
              <MarkdownContent content={output} />
            </div>
          ) : status === 'running' ? (
            <div className="inline-flex items-center gap-2 rounded-xl border border-zinc-800 bg-zinc-900/60 px-3.5 py-2.5 text-xs text-zinc-300">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-400" />
              <span>{liveHint || '응답 생성 중...'}</span>
            </div>
          ) : null}

          {status === 'running' && output && liveHint ? (
            <div className="inline-flex items-center gap-1.5 text-[11px] text-blue-300/90">
              <Loader2 className="h-3 w-3 animate-spin" />
              <span>{liveHint}</span>
            </div>
          ) : null}

          {status === 'failed' ? (
            <div className="flex items-start gap-2 rounded-xl border border-red-500/30 bg-red-500/10 px-3.5 py-2.5 text-xs text-red-200">
              <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-red-400" />
              <div className="space-y-0.5">
                <div className="font-mono font-semibold text-red-300">
                  {errorCode || 'RUN_FAILED'}
                </div>
                {errorMessage ? <div className="text-red-200/90">{errorMessage}</div> : null}
              </div>
            </div>
          ) : null}

          {status === 'cancelled' && !output ? (
            <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-200">
              실행이 중단되었습니다.
            </div>
          ) : null}

          <div className="flex flex-wrap items-center gap-2 text-[11px] text-zinc-500">
            <span className="inline-flex items-center gap-1 text-zinc-400">
              <StatusIcon status={status} />
              <span>{statusLabel(status)}</span>
            </span>
            {turns > 0 ? (
              <span className="inline-flex items-center gap-1">
                <Layers className="h-3 w-3" />
                {turns}턴
              </span>
            ) : null}
            {(inputTokens ?? 0) > 0 ||
            (outputTokens ?? 0) > 0 ||
            usagePartial ||
            (turns > 0 && inputTokens === null) ? (
              <span
                className="inline-flex items-center gap-1 font-mono"
                title={usagePartial ? '일부 모델 호출이 사용량을 보고하지 않아 최솟값입니다' : undefined}
              >
                {formatTokens(inputTokens, usagePartial)} in /{' '}
                {formatTokens(outputTokens, usagePartial)} out
              </span>
            ) : null}
            {durationMs !== null ? (
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3 w-3" />
                {formatDuration(durationMs)}
              </span>
            ) : null}
            {stopReason && stopReason !== 'end_turn' ? (
              <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
                {stopReason === 'approval_required' ? '승인 대기' : stopReason}
              </span>
            ) : null}

            <button
              type="button"
              onClick={onSelect}
              className={`ml-auto rounded-md border px-2 py-0.5 text-[11px] font-medium transition ${
                selected
                  ? 'border-blue-500/50 bg-blue-500/15 text-blue-300'
                  : 'border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:text-zinc-100'
              }`}
            >
              {runId === 'pending' ? '실행 중 상세' : '실행 상세'}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

export function ChatTimeline({
  agent,
  runs,
  liveRun,
  liveInspection,
  loadingRuns,
  selectedRunId,
  errorMessagesByRunId,
  onSelectRun,
  onPickPrompt,
}: ChatTimelineProps) {
  const bottomRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' });
  }, [runs.length, liveRun?.displayOutput, liveRun?.events.length]);

  if (loadingRuns) {
    return (
      <div className="flex flex-1 items-center justify-center text-xs text-zinc-400">
        <Loader2 className="mr-2 h-4 w-4 animate-spin" />
        세션 기록을 불러오는 중...
      </div>
    );
  }

  const hasContent = runs.length > 0 || liveRun !== null;

  if (!hasContent) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-4 py-10">
        <div className="w-full max-w-2xl space-y-6">
          <div className="space-y-2 text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-blue-500/30 bg-blue-500/10 text-blue-400">
              <Sparkles className="h-6 w-6" />
            </div>
            <h1 className="text-xl font-semibold tracking-tight text-zinc-100">
              {agent ? agent.name : 'Agent Workspace'}
            </h1>
            <p className="text-sm text-zinc-400">
              {agent?.description || 'FastAPI 에이전트 서버와 분리된 독립 웹 클라이언트입니다.'}
            </p>
          </div>

          {agent ? (
            <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
                  <Cpu className="h-3.5 w-3.5 text-blue-400" />
                  모델
                </div>
                <div className="mt-1 truncate font-mono text-xs text-zinc-200">{agent.model}</div>
              </div>
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
                  <Wrench className="h-3.5 w-3.5 text-emerald-400" />
                  등록 도구
                </div>
                <div className="mt-1 truncate font-mono text-xs text-zinc-200">
                  {agent.tools.length > 0 ? agent.tools.join(', ') : '없음 (템플릿)'}
                </div>
              </div>
              <div className="rounded-xl border border-zinc-800/80 bg-zinc-900/50 p-3">
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400">
                  <GitBranch className="h-3.5 w-3.5 text-violet-400" />
                  서브에이전트
                </div>
                <div className="mt-1 truncate font-mono text-xs text-zinc-200">
                  {agent.subagents.length > 0 ? agent.subagents.join(', ') : '없음'}
                </div>
              </div>
            </div>
          ) : null}

          <div className="space-y-2">
            <div className="text-xs font-medium text-zinc-500">예시 프롬프트</div>
            <div className="grid grid-cols-1 gap-2">
              {STARTER_PROMPTS.map((prompt) => (
                <button
                  key={prompt}
                  type="button"
                  onClick={() => onPickPrompt(prompt)}
                  className="rounded-xl border border-zinc-800/80 bg-zinc-900/40 px-3.5 py-2.5 text-left text-xs text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-900 hover:text-zinc-100"
                >
                  {prompt}
                </button>
              ))}
            </div>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex-1 overflow-y-auto px-3 py-6 sm:px-6">
      <div className="mx-auto max-w-3xl space-y-8">
        {runs.map((run) => (
          <RunCard
            key={run.id}
            runId={run.id}
            prompt={run.prompt}
            output={run.output ?? ''}
            status={run.status}
            turns={run.turns}
            inputTokens={run.input_tokens}
            outputTokens={run.output_tokens}
            usagePartial={run.usage_partial ?? false}
            durationMs={run.duration_ms}
            errorCode={run.error_code}
            errorMessage={errorMessagesByRunId[run.id] ?? null}
            stopReason={run.stop_reason}
            selected={selectedRunId === run.id}
            onSelect={() => onSelectRun(run.id)}
          />
        ))}

        {liveRun && liveInspection ? (
          <RunCard
            key={`live-${liveRun.runId}`}
            runId={liveRun.runId}
            prompt={liveRun.prompt}
            output={liveRun.displayOutput}
            status={liveRun.status}
            turns={liveInspection.turnsCount}
            inputTokens={liveInspection.usage.input_tokens}
            outputTokens={liveInspection.usage.output_tokens}
            usagePartial={liveInspection.usage.partial ?? false}
            durationMs={liveInspection.durationMs}
            errorCode={liveRun.errorCode}
            errorMessage={liveRun.errorMessage}
            stopReason={liveInspection.stopReason}
            liveHint={liveRun.status === 'running' ? liveActivityHint(liveRun) : undefined}
            selected={selectedRunId === liveRun.runId}
            onSelect={() => onSelectRun(liveRun.runId)}
          />
        ) : null}

        <div ref={bottomRef} />
      </div>
    </div>
  );
}
