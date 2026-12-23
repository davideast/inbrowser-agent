import { describe, expect, test } from 'bun:test';
import type { SessionEvent } from '@inbrowser/agent';
import { consumeSessionEvents } from '../src/controller.js';

async function* yieldEvents(events: SessionEvent[]): AsyncGenerator<SessionEvent> {
  for (const ev of events) yield ev;
}

describe('consumeSessionEvents', () => {
  test('records error events with and without code and populates turn.error', async () => {
    const recorded: Array<{ kind: string; summary: string; ok?: boolean }> = [];
    const turn = await consumeSessionEvents(
      yieldEvents([
        {
          kind: 'error',
          code: 'gemini.http_error',
          message: 'INVALID_ARGUMENT: missing schema type',
        },
        {
          kind: 'error',
          message: 'maxTurns reached',
        },
      ]),
      {
        onRecord: (kind, summary, ok) => recorded.push({ kind, summary, ok }),
      },
    );

    expect(turn.text).toBe('');
    expect(turn.error).toBe(
      'gemini.http_error: INVALID_ARGUMENT: missing schema type\nmaxTurns reached',
    );
    expect(recorded).toEqual([
      {
        kind: 'error',
        summary: 'gemini.http_error: INVALID_ARGUMENT: missing schema type',
        ok: false,
      },
      {
        kind: 'error',
        summary: 'maxTurns reached',
        ok: false,
      },
    ]);
  });

  test('preserves partial text alongside error events and omits error on clean turns', async () => {
    const recorded: Array<{ kind: string; summary: string; ok?: boolean }> = [];
    const partialTurn = await consumeSessionEvents(
      yieldEvents([
        { kind: 'text', chunk: 'Checking tests...' },
        { kind: 'error', code: 'API_ERROR', message: 'Upstream 500' },
      ]),
      {
        onRecord: (kind, summary, ok) => recorded.push({ kind, summary, ok }),
      },
    );
    expect(partialTurn.text).toBe('Checking tests...');
    expect(partialTurn.error).toBe('API_ERROR: Upstream 500');
    expect(recorded.map((r) => r.kind)).toEqual(['error', 'answer']);

    const cleanTurn = await consumeSessionEvents(
      yieldEvents([
        { kind: 'tool_started', callId: 'c1', name: 'bash', args: { cmd: 'node --test' } },
        {
          kind: 'tool_finished',
          callId: 'c1',
          result: { ok: true, summary: 'all tests passed' },
        },
        { kind: 'text', chunk: 'Done.' },
      ]),
    );
    expect(cleanTurn.text).toBe('Done.');
    expect('error' in cleanTurn).toBe(false);
    expect(cleanTurn.toolResults).toEqual([
      { name: 'bash', ok: true, summary: 'all tests passed' },
    ]);
  });
});
