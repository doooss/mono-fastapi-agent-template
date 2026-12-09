import { ArrowUp, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

const MAX_INPUT_LENGTH = 20_000;

interface ComposerProps {
  disabled: boolean;
  isStreaming: boolean;
  agentName: string;
  onSend: (prompt: string) => void;
  onStop: () => void;
}

export function Composer({
  disabled,
  isStreaming,
  agentName,
  onSend,
  onStop,
}: ComposerProps) {
  const [value, setValue] = useState('');
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 220)}px`;
  }, [value]);

  const trimmed = value.trim();
  const canSend = !disabled && !isStreaming && trimmed.length > 0 && value.length <= MAX_INPUT_LENGTH;

  const submit = () => {
    if (!canSend) return;
    const text = value;
    setValue('');
    onSend(text);
  };

  return (
    <div className="border-t border-zinc-800/80 bg-zinc-950/95 px-3 py-3 sm:px-6">
      <div className="mx-auto max-w-3xl">
        <div className="relative flex items-end gap-2 rounded-2xl border border-zinc-800 bg-zinc-900/90 p-2 shadow-sm transition focus-within:border-zinc-600">
          <textarea
            ref={textareaRef}
            rows={1}
            value={value}
            maxLength={MAX_INPUT_LENGTH}
            disabled={disabled && !isStreaming}
            placeholder={
              agentName
                ? `${agentName} 에이전트에게 요청하세요... (Enter 전송 · Shift+Enter 줄바꿈)`
                : '에이전트를 불러오는 중...'
            }
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing) return;
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                submit();
              }
            }}
            className="max-h-56 min-h-[40px] flex-1 resize-none bg-transparent px-2.5 py-2 text-sm text-zinc-100 placeholder-zinc-500 outline-none disabled:opacity-50"
          />

          {isStreaming ? (
            <button
              type="button"
              onClick={onStop}
              title="실행 중단"
              className="inline-flex h-9 shrink-0 items-center gap-1.5 rounded-xl bg-red-500/20 px-3 text-xs font-medium text-red-300 ring-1 ring-red-500/40 transition hover:bg-red-500/30"
            >
              <Square className="h-3.5 w-3.5 fill-current" />
              <span>중단</span>
            </button>
          ) : (
            <button
              type="button"
              disabled={!canSend}
              onClick={submit}
              title="전송"
              className="inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-zinc-100 text-zinc-950 transition hover:bg-white disabled:cursor-not-allowed disabled:bg-zinc-800 disabled:text-zinc-500"
            >
              <ArrowUp className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="mt-1.5 flex items-center justify-between px-1 text-[11px] text-zinc-500">
          <span>SSE 스트리밍 · 같은 이벤트 계약(Messages · Agent SDK · Managed)</span>
          {value.length > 0 ? (
            <span className={value.length > MAX_INPUT_LENGTH - 500 ? 'text-amber-400' : ''}>
              {value.length.toLocaleString()} / {MAX_INPUT_LENGTH.toLocaleString()}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  );
}
