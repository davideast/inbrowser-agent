import { describe, expect, test } from 'bun:test';
import type { PageDriver } from '@inbrowser/driver';
import { createDriverTools } from '@inbrowser/driver/tools';
import type { ToolSpec } from '@inbrowser/model';
import { toAnthropicTools } from '@inbrowser/model/providers/anthropic';
import {
  type FirebaseAiLogicGenerativeModelLike,
  createFirebaseAiLogicModelClient,
} from '@inbrowser/model/providers/firebase-ai-logic';
import { buildGeminiRequest } from '@inbrowser/model/providers/gemini';
import { toOaiTools } from '@inbrowser/model/providers/openrouter';
import { nodeSandboxTools } from '@inbrowser/sandbox/node';

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function assertTypedSchema(node: unknown, path: string): void {
  if (!isRecord(node)) return;
  expect(
    typeof node.type === 'string' || Array.isArray(node.anyOf),
    `${path} must declare type or anyOf`,
  ).toBe(true);
  if (isRecord(node.properties)) {
    for (const [key, prop] of Object.entries(node.properties)) {
      assertTypedSchema(prop, `${path}.properties.${key}`);
    }
  }
  if (node.items !== undefined) {
    assertTypedSchema(node.items, `${path}.items`);
  }
  if (Array.isArray(node.anyOf)) {
    node.anyOf.forEach((branch, index) => assertTypedSchema(branch, `${path}.anyOf[${index}]`));
  }
}

function assertNoAdditionalProperties(node: unknown, path: string): void {
  if (Array.isArray(node)) {
    node.forEach((item, index) => assertNoAdditionalProperties(item, `${path}[${index}]`));
    return;
  }
  if (!isRecord(node)) return;
  expect('additionalProperties' in node, `${path} leaked additionalProperties`).toBe(false);
  for (const [key, value] of Object.entries(node)) {
    assertNoAdditionalProperties(value, `${path}.${key}`);
  }
}

const STUB_DRIVER: PageDriver = {
  capabilities: { allowEval: true, capture: true, observe: true, act: true },
  async observe() {
    throw new Error('unused');
  },
  async act() {
    throw new Error('unused');
  },
  async capture() {
    throw new Error('unused');
  },
  async eval() {
    throw new Error('unused');
  },
  dispose() {},
};

const ALL_TOOL_SPECS: ToolSpec[] = [
  ...nodeSandboxTools({ packages: true, git: true, preview: true }),
  ...createDriverTools(STUB_DRIVER, { allowEval: true }),
  {
    name: 'restart_preview',
    description:
      'Restart the Node HTTP preview server after editing server or database code and reconnect @inbrowser/driver.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  },
].map((tool) => ({
  type: 'function' as const,
  function: {
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  },
}));

describe('cross-provider tool schema validation', () => {
  test('every sandbox/node, driver, and example tool passes Gemini v1beta and strict Firebase AI Logic', async () => {
    const names = ALL_TOOL_SPECS.map((t) => t.function.name);
    expect(names).toContain('package_install');
    expect(names).toContain('ui_act');
    expect(names).toContain('ui_capture');
    expect(names).toContain('preview_port');

    // 1. Gemini v1beta request encoder.
    const geminiBody = JSON.parse(
      await buildGeminiRequest(
        { apiKey: 'test-key', model: 'gemini-2.5-flash' },
        { messages: [{ role: 'user', text: 'hi' }], tools: ALL_TOOL_SPECS, toolUseEnabled: true },
      ).text(),
    ) as {
      tools?: Array<{ functionDeclarations: Array<{ name: string; parameters: unknown }> }>;
    };
    const geminiDecls = geminiBody.tools?.[0]?.functionDeclarations ?? [];
    expect(geminiDecls).toHaveLength(ALL_TOOL_SPECS.length);
    for (const decl of geminiDecls) {
      assertTypedSchema(decl.parameters, `gemini:${decl.name}`);
      assertNoAdditionalProperties(decl.parameters, `gemini:${decl.name}`);
    }

    // 2. Strict Firebase AI Logic adapter (runs sanitizeGeminiSchema with rejectUnsupported: true).
    const capturedRequests: unknown[] = [];
    const fakeModel: FirebaseAiLogicGenerativeModelLike = {
      model: 'models/gemini-2.5-flash',
      async generateContentStream(request) {
        capturedRequests.push(request);
        return {
          stream: (async function* () {
            yield {
              candidates: [
                {
                  content: { role: 'model', parts: [{ text: 'ok' }] },
                  finishReason: 'STOP',
                },
              ],
            };
            yield { usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } };
          })(),
          response: Promise.resolve({}),
        };
      },
    };
    const firebaseClient = createFirebaseAiLogicModelClient(fakeModel);
    for await (const _ev of firebaseClient.chat(
      { messages: [{ role: 'user', text: 'hi' }], tools: ALL_TOOL_SPECS, toolUseEnabled: true },
      new AbortController().signal,
    )) {
      // drain
    }
    const strictDecls = (
      capturedRequests[0] as {
        tools: Array<{ functionDeclarations: Array<{ name: string; parameters: unknown }> }>;
      }
    ).tools[0]!.functionDeclarations;
    expect(strictDecls).toHaveLength(ALL_TOOL_SPECS.length);
    for (const decl of strictDecls) {
      assertTypedSchema(decl.parameters, `firebase:${decl.name}`);
      assertNoAdditionalProperties(decl.parameters, `firebase:${decl.name}`);
    }
  });

  test('every sandbox/node, driver, and example tool encodes cleanly for OpenAI/OpenRouter and Anthropic', () => {
    const oaiTools = toOaiTools(ALL_TOOL_SPECS) as Array<{
      type: string;
      function: { name: string; parameters: unknown };
    }>;
    const anthropicTools = toAnthropicTools(ALL_TOOL_SPECS) ?? [];

    expect(oaiTools).toHaveLength(ALL_TOOL_SPECS.length);
    expect(anthropicTools).toHaveLength(ALL_TOOL_SPECS.length);

    for (const tool of oaiTools) {
      expect(tool.type).toBe('function');
      assertTypedSchema(tool.function.parameters, `oai:${tool.function.name}`);
    }
    for (const tool of anthropicTools) {
      assertTypedSchema(tool.input_schema, `anthropic:${tool.name}`);
    }
  });
});
