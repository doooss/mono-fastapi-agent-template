import { describe, expect, it } from 'vitest';

import { parseSseStream } from '../lib/sse';

function streamFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
}

describe('parseSseStream', () => {
  it('reassembles events split across arbitrary chunks and ignores ping comments', async () => {
    const stream = streamFromChunks([
      ': ping\r\n\r\n',
      'event: run.started\r\nid: 1\r\ndata: {"type":"run.sta',
      'rted","seq":1}\r\n\r\nevent: text.delta\nid: 2\n',
      'data: {"type":"text.delta","text":"안녕"}\n\n',
    ]);

    const items = [];
    for await (const msg of parseSseStream(stream)) {
      items.push(msg);
    }

    expect(items).toEqual([
      { event: 'run.started', id: '1', data: '{"type":"run.started","seq":1}' },
      { event: 'text.delta', id: '2', data: '{"type":"text.delta","text":"안녕"}' },
    ]);
  });

  it('joins multi-line data fields and flushes trailing event without final newline', async () => {
    const stream = streamFromChunks(['event: custom\ndata: line1\ndata: line2']);

    const items = [];
    for await (const msg of parseSseStream(stream)) {
      items.push(msg);
    }

    expect(items).toEqual([{ event: 'custom', id: null, data: 'line1\nline2' }]);
  });
});
