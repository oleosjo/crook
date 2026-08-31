import { describe, expect, it, vi } from 'vitest';
import { ReconnectingSse, readSseStream, type SseMessage } from './sse';

function responseFrom(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { 'Content-Type': 'text/event-stream' } },
  );
}

describe('SSE helpers', () => {
  it('parses split, multiline, and CRLF events', async () => {
    const messages: SseMessage[] = [];
    const received = await readSseStream(
      responseFrom(['event: update\r\nid: 1\r\ndata: first', '\r\ndata: second\r\n\r\n']),
      message => messages.push(message),
    );

    expect(received).toBe(true);
    expect(messages).toEqual([{ event: 'update', id: '1', data: 'first\nsecond' }]);
  });

  it('reconnects after EOF until explicitly stopped', async () => {
    const fetcher = vi.fn(async () => responseFrom(['data: event\n\n']));
    const onConnected = vi.fn();
    const onReconnect = vi.fn();
    const messages: SseMessage[] = [];
    let subscription: ReconnectingSse;
    subscription = new ReconnectingSse({
      url: 'http://127.0.0.1/events',
      fetcher,
      onConnected,
      onReconnect,
      reconnectDelayMs: 0,
      onMessage: message => {
        messages.push(message);
        if (messages.length === 2) void subscription.stop();
      },
    });

    await subscription.start();
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(onConnected).toHaveBeenCalledTimes(2);
    expect(onReconnect).toHaveBeenCalledOnce();
    expect(messages).toHaveLength(2);
  });
});
