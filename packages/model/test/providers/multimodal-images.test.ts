import { describe, expect, test } from 'bun:test';
import type { ModelImageAttachment, ModelMessage, ModelRequest } from '../../src/contract.js';
import { toAnthropicMessages } from '../../src/providers/anthropic.js';
import {
  type FirebaseAiLogicGenerativeModelLike,
  createFirebaseAiLogicModelClient,
} from '../../src/providers/firebase-ai-logic.js';
import { buildGeminiRequest } from '../../src/providers/gemini.js';
import { toOaiMessages } from '../../src/providers/oai-compat.js';

const PNG_IMG: ModelImageAttachment = {
  mimeType: 'image/png',
  data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2Z0AAAAASUVORK5CYII=',
  label: 'screenshot 800x600',
};

const PARALLEL_TOOL_MESSAGES: ModelMessage[] = [
  { role: 'system', text: 'Inspect the preview.' },
  { role: 'user', text: 'Check the layout.', images: [PNG_IMG] },
  {
    role: 'assistant',
    text: '',
    toolCalls: [
      { id: 'call_1', name: 'ui_observe', args: {} },
      { id: 'call_2', name: 'ui_capture', args: { mode: 'screenshot', format: 'png' } },
    ],
  },
  {
    role: 'tool',
    toolCallId: 'call_1',
    name: 'ui_observe',
    resultJson: JSON.stringify({ ok: true, summary: 'rev: 1' }),
    text: '',
  },
  {
    role: 'tool',
    toolCallId: 'call_2',
    name: 'ui_capture',
    resultJson: JSON.stringify({ ok: true, summary: 'capture: image/png 800x600' }),
    images: [PNG_IMG],
    text: '',
  },
];

describe('multimodal image attachments across model providers', () => {
  test('Gemini encodes user and parallel tool-result images as inlineData parts', async () => {
    const req: ModelRequest = {
      messages: PARALLEL_TOOL_MESSAGES,
      tools: [],
      toolUseEnabled: false,
    };
    const body = JSON.parse(
      await buildGeminiRequest({ apiKey: 'sk-test', model: 'gemini-2.5-flash' }, req).text(),
    ) as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };

    expect(body.contents).toHaveLength(3);
    expect(body.contents[0]).toEqual({
      role: 'user',
      parts: [
        { text: 'Check the layout.' },
        { inlineData: { mimeType: 'image/png', data: PNG_IMG.data } },
      ],
    });
    expect(body.contents[1]?.role).toBe('model');
    expect(body.contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'ui_observe',
            response: { result: { ok: true, summary: 'rev: 1' } },
          },
        },
        {
          functionResponse: {
            name: 'ui_capture',
            response: { result: { ok: true, summary: 'capture: image/png 800x600' } },
          },
        },
        { inlineData: { mimeType: 'image/png', data: PNG_IMG.data } },
      ],
    });
  });

  test('Firebase AI Logic encodes user inlineData and follow-up user inlineData after function turn', async () => {
    const requests: unknown[] = [];
    const model: FirebaseAiLogicGenerativeModelLike = {
      model: 'models/gemini-2.5-flash',
      async generateContentStream(request) {
        requests.push(request);
        return {
          stream: (async function* () {
            yield {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'Looks good.' }] },
                  finishReason: 'STOP',
                },
              ],
            };
            yield { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2 } };
          })(),
          response: Promise.resolve({}),
        };
      },
    };
    const client = createFirebaseAiLogicModelClient(model);
    for await (const _ev of client.chat(
      { messages: PARALLEL_TOOL_MESSAGES, tools: [], toolUseEnabled: false },
      new AbortController().signal,
    )) {
      // drain
    }

    expect(requests).toHaveLength(1);
    const sent = requests[0] as {
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(sent.contents[0]).toEqual({
      role: 'user',
      parts: [
        { text: 'Check the layout.' },
        { inlineData: { mimeType: 'image/png', data: PNG_IMG.data } },
      ],
    });
    expect(sent.contents[2]?.role).toBe('function');
    expect(sent.contents[2]?.parts).toHaveLength(2);
    expect(sent.contents[3]).toEqual({
      role: 'user',
      parts: [{ inlineData: { mimeType: 'image/png', data: PNG_IMG.data } }],
    });
  });

  test('OpenAI-compatible / OpenRouter answers every tool call first then attaches image_url user turn', () => {
    const oai = toOaiMessages(PARALLEL_TOOL_MESSAGES);
    expect(oai[0]).toEqual({ role: 'system', content: 'Inspect the preview.' });
    expect(oai[1]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Check the layout.' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_IMG.data}` } },
      ],
    });
    expect(oai[2]?.role).toBe('assistant');
    // Both tool messages immediately follow assistant tool_calls with plain string content.
    expect(oai[3]).toMatchObject({ role: 'tool', tool_call_id: 'call_1', name: 'ui_observe' });
    expect(typeof oai[3]?.content).toBe('string');
    expect(oai[4]).toMatchObject({ role: 'tool', tool_call_id: 'call_2', name: 'ui_capture' });
    expect(typeof oai[4]?.content).toBe('string');
    // Follow-up user turn carries the image_url data URL.
    expect(oai[5]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Tool image attachment(s): screenshot 800x600' },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${PNG_IMG.data}` } },
      ],
    });
  });

  test('Anthropic encodes user images and native multimodal tool_result content blocks', () => {
    const { system, msgs } = toAnthropicMessages(PARALLEL_TOOL_MESSAGES);
    expect(system).toBe('Inspect the preview.');
    expect(msgs[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'Check the layout.' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: PNG_IMG.data },
        },
      ],
    });
    expect(msgs[1]?.role).toBe('assistant');
    expect(msgs[2]).toEqual({
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: 'call_1',
          content: JSON.stringify({ ok: true, summary: 'rev: 1' }),
        },
        {
          type: 'tool_result',
          tool_use_id: 'call_2',
          content: [
            {
              type: 'text',
              text: JSON.stringify({ ok: true, summary: 'capture: image/png 800x600' }),
            },
            {
              type: 'image',
              source: { type: 'base64', media_type: 'image/png', data: PNG_IMG.data },
            },
          ],
        },
      ],
    });
  });

  test('preserves plain string message shapes when images are absent', () => {
    const plain: ModelMessage[] = [
      { role: 'user', text: 'Hello' },
      { role: 'assistant', text: '', toolCalls: [{ id: 'c1', name: 'read', args: { p: 'a.ts' } }] },
      { role: 'tool', toolCallId: 'c1', name: 'read', resultJson: '{"ok":true}', text: '' },
    ];
    const oai = toOaiMessages(plain);
    expect(oai[0]).toEqual({ role: 'user', content: 'Hello' });
    expect(oai).toHaveLength(3);

    const { msgs } = toAnthropicMessages(plain);
    expect(msgs[0]).toEqual({ role: 'user', content: 'Hello' });
    expect(msgs[2]).toEqual({
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'c1', content: '{"ok":true}' }],
    });
  });
});
