import { describe, expect, test } from 'bun:test';
import { geminiModelClient } from '@inbrowser/model/providers/gemini';
import { openrouterModelClient } from '@inbrowser/model/providers/openrouter';
import {
  type SessionEvent,
  type ToolHandler,
  createAgentSession,
  createDispatch,
  createMetricsCollector,
  createReactLoopStrategy,
  createToolRegistry,
  serializeToolResultForModel,
} from '../src/index.js';

const TINY_PNG_B64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=';

function makeSseResponse(lines: string[]): Response {
  const body = `${lines.map((l) => `data: ${l}\n\n`).join('')}`;
  return new Response(body, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

describe('serializeToolResultForModel', () => {
  test('omits data when omitDataFromModel is true and strips host-only fields', () => {
    const out = serializeToolResultForModel({
      ok: true,
      summary: 'capture: image/png 800x600 (65536 bytes)',
      data: { bytes: new Uint8Array(65536), width: 800, height: 600 },
      images: [{ mimeType: 'image/png', data: TINY_PNG_B64, label: 'screenshot 800x600' }],
      omitDataFromModel: true,
      workspacePatch: { rules: 'secret' },
    });
    expect(out).toEqual({
      ok: true,
      summary: 'capture: image/png 800x600 (65536 bytes)',
    });
  });

  test('replaces binary buffers inside data with compact placeholders instead of JSON byte maps', () => {
    const bytes = new Uint8Array(4096);
    bytes.fill(0x89);
    const ab = new ArrayBuffer(128);
    const out = serializeToolResultForModel({
      ok: true,
      summary: 'read binary',
      data: { bytes, raw: ab, nested: { slice: new Int16Array(10) } },
    });
    const json = JSON.stringify(out);
    expect(json.length).toBeLessThan(256);
    expect(json).not.toContain('"0":137');
    expect(out).toEqual({
      ok: true,
      summary: 'read binary',
      data: {
        bytes: '[binary 4096 bytes]',
        raw: '[binary 128 bytes]',
        nested: { slice: '[binary 20 bytes]' },
      },
    });
  });

  test('handles circular structures cleanly', () => {
    const cyclic: Record<string, unknown> = { a: 1 };
    cyclic.self = cyclic;
    const out = serializeToolResultForModel({
      ok: true,
      summary: 'cyclic',
      data: cyclic,
    });
    expect(out).toEqual({
      ok: true,
      summary: 'cyclic',
      data: { a: 1, self: '[circular]' },
    });
  });
});

describe('multimodal ui_capture delivery over real provider HTTP wire', () => {
  function makeCaptureTool(rawBytes: Uint8Array): ToolHandler {
    return {
      name: 'ui_capture',
      description: 'Capture screenshot',
      parameters: {
        type: 'object',
        properties: { mode: { type: 'string', enum: ['screenshot'] } },
        required: ['mode'],
      },
      async execute() {
        return {
          ok: true,
          summary: `capture:\n  mimeType: image/png\n  width: 800\n  height: 600\n  bytes: ${rawBytes.byteLength}`,
          data: { bytes: rawBytes, mimeType: 'image/png', width: 800, height: 600 },
          images: [{ mimeType: 'image/png', data: TINY_PNG_B64, label: 'screenshot 800x600' }],
          omitDataFromModel: true,
        };
      },
    };
  }

  test('delivers screenshot inlineData to Gemini without JSON-expanding raw bytes and keeps host data intact', async () => {
    const rawBytes = new Uint8Array(64 * 1024).fill(0xab);
    const seenBodies: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    let callCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const text =
        input instanceof Request
          ? await input.clone().text()
          : typeof init?.body === 'string'
            ? init.body
            : '';
      seenBodies.push(JSON.parse(text) as Record<string, unknown>);
      callCount += 1;
      if (callCount === 1) {
        return makeSseResponse([
          JSON.stringify({
            candidates: [
              {
                content: {
                  role: 'model',
                  parts: [{ functionCall: { name: 'ui_capture', args: { mode: 'screenshot' } } }],
                },
                finishReason: 'STOP',
              },
            ],
            usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5 },
          }),
        ]);
      }
      return makeSseResponse([
        JSON.stringify({
          candidates: [
            {
              content: { role: 'model', parts: [{ text: 'I see the 800x600 screenshot.' }] },
              finishReason: 'STOP',
            },
          ],
          usageMetadata: { promptTokenCount: 50, candidatesTokenCount: 8 },
        }),
      ]);
    }) as typeof fetch;

    try {
      const registry = createToolRegistry();
      registry.register(makeCaptureTool(rawBytes));
      const session = createAgentSession({
        strategy: createReactLoopStrategy(),
        llm: geminiModelClient({ apiKey: 'test-key', model: 'gemini-2.5-flash' }),
        tools: createDispatch(registry),
        toolList: registry.list(),
        toolContext: () => ({ signal: new AbortController().signal }),
        systemPromptBuilder: () => 'Inspect UI.',
        metrics: createMetricsCollector(),
        history: [],
      });

      let hostCaptureBytes: Uint8Array | undefined;
      let finalText = '';
      for await (const ev of session.submit(
        'Take a screenshot.',
        new AbortController().signal,
      ) as AsyncIterable<SessionEvent>) {
        if (ev.kind === 'tool_finished') {
          hostCaptureBytes = (ev.result.data as { bytes?: Uint8Array } | undefined)?.bytes;
        } else if (ev.kind === 'text') {
          finalText += ev.chunk;
        }
      }

      expect(finalText).toBe('I see the 800x600 screenshot.');
      expect(hostCaptureBytes).toBe(rawBytes);
      expect(seenBodies).toHaveLength(2);

      const secondBodyJson = JSON.stringify(seenBodies[1]);
      expect(secondBodyJson).not.toContain('"0":171');
      expect(secondBodyJson.length).toBeLessThan(2048);

      const contents = seenBodies[1]!.contents as Array<{
        role: string;
        parts: Array<Record<string, unknown>>;
      }>;
      const toolTurn = contents[2]!;
      expect(toolTurn.role).toBe('user');
      expect(toolTurn.parts[0]).toMatchObject({
        functionResponse: {
          name: 'ui_capture',
          response: { result: { ok: true } },
        },
      });
      expect(toolTurn.parts[1]).toEqual({
        inlineData: { mimeType: 'image/png', data: TINY_PNG_B64 },
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('delivers screenshot image_url to OpenRouter in a follow-up user message without byte expansion', async () => {
    const rawBytes = new Uint8Array(64 * 1024).fill(0xcd);
    const seenBodies: Array<Record<string, unknown>> = [];
    const originalFetch = globalThis.fetch;
    let callCount = 0;

    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const text =
        input instanceof Request
          ? await input.clone().text()
          : typeof init?.body === 'string'
            ? init.body
            : '';
      seenBodies.push(JSON.parse(text) as Record<string, unknown>);
      callCount += 1;
      if (callCount === 1) {
        return makeSseResponse([
          JSON.stringify({
            choices: [
              {
                delta: {
                  tool_calls: [
                    {
                      index: 0,
                      id: 'call_cap_1',
                      type: 'function',
                      function: { name: 'ui_capture', arguments: '{"mode":"screenshot"}' },
                    },
                  ],
                },
                finish_reason: 'tool_calls',
              },
            ],
            usage: { prompt_tokens: 20, completion_tokens: 5 },
          }),
          '[DONE]',
        ]);
      }
      return makeSseResponse([
        JSON.stringify({
          choices: [{ delta: { content: 'Screenshot received.' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 50, completion_tokens: 4 },
        }),
        '[DONE]',
      ]);
    }) as typeof fetch;

    try {
      const registry = createToolRegistry();
      registry.register(makeCaptureTool(rawBytes));
      const session = createAgentSession({
        strategy: createReactLoopStrategy(),
        llm: openrouterModelClient({ apiKey: 'test-key', model: 'anthropic/claude-3.5-sonnet' }),
        tools: createDispatch(registry),
        toolList: registry.list(),
        toolContext: () => ({ signal: new AbortController().signal }),
        systemPromptBuilder: () => 'Inspect UI.',
        metrics: createMetricsCollector(),
        history: [],
      });

      let finalText = '';
      for await (const ev of session.submit(
        'Take a screenshot.',
        new AbortController().signal,
      ) as AsyncIterable<SessionEvent>) {
        if (ev.kind === 'text') finalText += ev.chunk;
      }

      expect(finalText).toBe('Screenshot received.');
      expect(seenBodies).toHaveLength(2);
      const secondBodyJson = JSON.stringify(seenBodies[1]);
      expect(secondBodyJson).not.toContain('"0":205');
      expect(secondBodyJson.length).toBeLessThan(2048);

      const messages = seenBodies[1]!.messages as Array<{ role: string; content: unknown }>;
      expect(messages[3]?.role).toBe('tool');
      expect(typeof messages[3]?.content).toBe('string');
      expect(messages[4]).toEqual({
        role: 'user',
        content: [
          { type: 'text', text: 'Tool image attachment(s): screenshot 800x600' },
          { type: 'image_url', image_url: { url: `data:image/png;base64,${TINY_PNG_B64}` } },
        ],
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
