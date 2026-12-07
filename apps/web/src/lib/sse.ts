export interface RawSseMessage {
  event: string;
  id: string | null;
  data: string;
}

/**
 * Parses an HTTP `text/event-stream` ReadableStream into SSE messages.
 * Handles arbitrary UTF-8 chunk boundaries, CRLF/LF line endings, comments, and multi-line data.
 */
export async function* parseSseStream(
  stream: ReadableStream<Uint8Array>,
): AsyncGenerator<RawSseMessage> {
  const reader = stream.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let eventName = 'message';
  let eventId: string | null = null;
  let dataLines: string[] = [];

  const flushEvent = (): RawSseMessage | null => {
    if (dataLines.length === 0) {
      eventName = 'message';
      eventId = null;
      return null;
    }
    const msg: RawSseMessage = {
      event: eventName,
      id: eventId,
      data: dataLines.join('\n'),
    };
    eventName = 'message';
    eventId = null;
    dataLines = [];
    return msg;
  };

  const processLine = (rawLine: string): RawSseMessage | null => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '') {
      return flushEvent();
    }
    if (line.startsWith(':')) {
      return null;
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    if (field === 'event') {
      eventName = value || 'message';
    } else if (field === 'data') {
      dataLines.push(value);
    } else if (field === 'id') {
      eventId = value;
    }
    return null;
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIdx = buffer.indexOf('\n');
      while (newlineIdx !== -1) {
        const line = buffer.slice(0, newlineIdx);
        buffer = buffer.slice(newlineIdx + 1);
        const message = processLine(line);
        if (message) {
          yield message;
        }
        newlineIdx = buffer.indexOf('\n');
      }
    }

    buffer += decoder.decode();
    if (buffer.length > 0) {
      for (const line of buffer.split('\n')) {
        const message = processLine(line);
        if (message) {
          yield message;
        }
      }
    }
    const trailing = flushEvent();
    if (trailing) {
      yield trailing;
    }
  } finally {
    reader.releaseLock();
  }
}
