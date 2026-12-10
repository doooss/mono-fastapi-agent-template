import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';
import type { ApprovalAnswer, ApprovalRequestedEvent } from '../lib/types';

// 승인을 기다리며 멈춘 도구 호출 — 이름과 인자를 그대로 보여 주고 call_id 로 답한다.
// 답하지 않은 호출은 서버가 거부로 처리하므로, 모두 고른 뒤에만 보낸다.
// 창을 닫거나 새로 고쳐도 실행은 멈춘 채 기다린다(자동 승인 · 취소 없음).
export function ApprovalPanel({
  approvals,
  disabled,
  onSubmit,
}: {
  approvals: ApprovalRequestedEvent[];
  disabled: boolean;
  onSubmit: (answers: Record<string, ApprovalAnswer>) => void;
}) {
  const [answers, setAnswers] = useState<Record<string, ApprovalAnswer>>({});
  const complete = approvals.every((a) => answers[a.call_id]);

  return (
    <section
      aria-label="도구 호출 승인"
      aria-live="polite"
      className="mx-auto mb-2 w-full max-w-3xl space-y-2 rounded-xl border border-amber-500/30 bg-amber-500/5 p-3"
    >
      <div className="flex items-center gap-2 text-xs font-medium text-amber-200">
        <ShieldAlert className="h-4 w-4" aria-hidden="true" />
        에이전트가 승인을 기다립니다
      </div>
      {approvals.map((approval) => {
        const answer = answers[approval.call_id];
        return (
          <div
            key={approval.call_id}
            className="rounded-lg border border-zinc-800 bg-zinc-950/60 p-2.5 text-xs"
          >
            <div className="flex items-center gap-2">
              <span className="font-mono font-medium text-zinc-100">{approval.name}</span>
              <span className="text-[10px] text-zinc-500">
                {approval.permission === 'human_only' ? '사람 승인 필요' : '승인 필요'} · {approval.reason}
              </span>
            </div>
            <pre className="mt-2 max-h-40 overflow-auto rounded bg-zinc-900 p-2 font-mono text-[11px] text-zinc-300">
              {JSON.stringify(approval.input, null, 2)}
            </pre>
            <div className="mt-2 flex gap-2" role="group" aria-label={`${approval.name} 승인 여부`}>
              {(['approve', 'deny'] as const).map((choice) => (
                <button
                  key={choice}
                  type="button"
                  aria-pressed={answer === choice}
                  disabled={disabled}
                  onClick={() => setAnswers((prev) => ({ ...prev, [approval.call_id]: choice }))}
                  className={`rounded-md border px-2.5 py-1 transition disabled:opacity-50 ${
                    answer === choice
                      ? choice === 'approve'
                        ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                        : 'border-red-500/60 bg-red-500/15 text-red-200'
                      : 'border-zinc-700 text-zinc-300 hover:bg-zinc-800'
                  }`}
                >
                  {choice === 'approve' ? '승인' : '거부'}
                </button>
              ))}
            </div>
          </div>
        );
      })}
      <div className="flex items-center justify-end gap-3">
        <span className="text-[11px] text-zinc-500">
          답하지 않고 새 메시지를 보내면 기다리는 호출은 모두 거부됩니다
        </span>
        <button
          type="button"
          disabled={disabled || !complete}
          onClick={() => onSubmit(answers)}
          className="rounded-md bg-zinc-100 px-3 py-1.5 text-xs font-medium text-zinc-900 transition hover:bg-white disabled:opacity-40"
        >
          답하고 이어서 실행
        </button>
      </div>
    </section>
  );
}
