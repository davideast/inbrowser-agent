import type { ModelClient, ModelEvent, ModelMessage, ModelRequest } from '@inbrowser/model';

function readLatestObserveRev(messages: readonly ModelMessage[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg?.role !== 'tool' || msg.name !== 'ui_observe' || !msg.resultJson) continue;
    try {
      const parsed = JSON.parse(msg.resultJson) as {
        summary?: string;
        data?: { rev?: number };
      };
      if (typeof parsed.data?.rev === 'number') return parsed.data.rev;
      const match = /\brev:\s*(\d+)/.exec(parsed.summary ?? '');
      if (match) return Number(match[1]);
    } catch {
      // Ignore malformed JSON and keep scanning backwards.
    }
  }
  return 1;
}

/**
 * Deterministic scripted `ModelClient` for zero-API-key local demo and E2E runs.
 * Drives the full closed-loop coding-agent sequence using real tool calls
 * against `@inbrowser/sandbox/node` and `@inbrowser/driver`.
 */
export function createScriptedBugfixModelClient(): ModelClient {
  let step = 0;

  return {
    id: 'demo:scripted-bugfix',
    supportsTools: true,
    async *chat(req: ModelRequest): AsyncIterable<ModelEvent> {
      const emit = async function* (events: readonly ModelEvent[]): AsyncIterable<ModelEvent> {
        for (const ev of events) yield ev;
        yield {
          kind: 'usage',
          usage: { promptTokens: 42, outputTokens: 18 },
        };
      };

      const currentStep = step++;
      if (currentStep === 0) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-1-test-fail',
            name: 'bash',
            args: { command: 'node --test tasks.test.mjs' },
          },
        ]);
        return;
      }

      if (currentStep === 1) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-2-observe-before',
            name: 'ui_observe',
            args: { includeAllText: true },
          },
        ]);
        return;
      }

      if (currentStep === 2) {
        const rev = readLatestObserveRev(req.messages);
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-3-act-repro',
            name: 'ui_act',
            args: {
              rev,
              steps: [
                {
                  kind: 'fill',
                  target: { driver: 'tasks.input' },
                  value: 'Verify driver + node loop',
                },
                {
                  kind: 'click',
                  target: { driver: 'tasks.add' },
                },
                {
                  kind: 'waitFor',
                  text: 'Open tasks: 2 / 2',
                },
                {
                  kind: 'click',
                  target: { driver: 'tasks.toggle-1' },
                },
              ],
            },
          },
          {
            kind: 'tool_call',
            id: 'demo-4-capture-before',
            name: 'ui_capture',
            args: { mode: 'screenshot', format: 'png' },
          },
        ]);
        return;
      }

      if (currentStep === 3) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-5-read-tasks',
            name: 'read',
            args: { path: 'tasks.mjs' },
          },
        ]);
        return;
      }

      if (currentStep === 4) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-6-edit-tasks',
            name: 'edit',
            args: {
              path: 'tasks.mjs',
              oldText: 'db.prepare("UPDATE tasks SET done = 0 WHERE id = ?").run(Number(id));',
              newText:
                'db.prepare("UPDATE tasks SET done = CASE WHEN done = 0 THEN 1 ELSE 0 END WHERE id = ?").run(Number(id));',
            },
          },
        ]);
        return;
      }

      if (currentStep === 5) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-7-test-pass',
            name: 'bash',
            args: { command: 'node --test tasks.test.mjs' },
          },
        ]);
        return;
      }

      if (currentStep === 6) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-8-restart-preview',
            name: 'restart_preview',
            args: {},
          },
        ]);
        return;
      }

      if (currentStep === 7) {
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-9-observe-after',
            name: 'ui_observe',
            args: { includeAllText: true },
          },
        ]);
        return;
      }

      if (currentStep === 8) {
        const rev = readLatestObserveRev(req.messages);
        yield* emit([
          {
            kind: 'tool_call',
            id: 'demo-10-act-verify',
            name: 'ui_act',
            args: {
              rev,
              steps: [
                {
                  kind: 'waitFor',
                  text: 'Open tasks: 2 / 2',
                },
                {
                  kind: 'click',
                  target: { driver: 'tasks.toggle-1' },
                },
                {
                  kind: 'waitFor',
                  text: 'Open tasks: 1 / 2',
                },
              ],
            },
          },
          {
            kind: 'tool_call',
            id: 'demo-11-capture-after',
            name: 'ui_capture',
            args: { mode: 'screenshot', format: 'png' },
          },
        ]);
        return;
      }

      yield* emit([
        {
          kind: 'text',
          text: 'Fixed toggleTask() in tasks.mjs so completing a task flips done between 0 and 1. Verified node --test tasks.test.mjs passes and confirmed via @inbrowser/driver that clicking Complete updates the live Task Board to "Open tasks: 1 / 2".',
        },
      ]);
    },
  };
}
