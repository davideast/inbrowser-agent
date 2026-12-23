import { describe, expect, it } from 'bun:test';
import type { ModelRequest, ToolSpec } from '../../src/contract';
import { toAnthropicTools } from '../../src/providers/anthropic';
import { buildGeminiRequest } from '../../src/providers/gemini';
import { toOaiTools as llamaServerTools } from '../../src/providers/llama-server';
import { toOaiTools as oaiCompatTools } from '../../src/providers/oai-compat';
import { toOaiTools as ollamaTools } from '../../src/providers/ollama';
import { toOaiTools as openrouterTools } from '../../src/providers/openrouter';
import { toOaiTools as requestyTools } from '../../src/providers/requesty';

// The unified ModelClient contract carries tools in the nested OAI `ToolSpec`
// shape ({ type:'function', function:{ name, description, parameters } }). Each
// provider translates that to its own wire format. These assert the translation,
// which the ModelClient migration changed (relay's old tool shape was flat) and
// which nothing else exercises — every other provider test runs with `tools: []`.

const TOOLS: ToolSpec[] = [
  {
    type: 'function',
    function: {
      name: 'search_docs',
      description: 'Search the documentation',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'the query' } },
        required: ['query'],
      },
    },
  },
];

const OAI_EXPECTED = [
  {
    type: 'function',
    function: {
      name: 'search_docs',
      description: 'Search the documentation',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'the query' } },
        required: ['query'],
      },
    },
  },
];

describe('provider tool-wire encoding (nested ToolSpec)', () => {
  it('openrouter: nested OAI tools', () => {
    expect(openrouterTools(TOOLS)).toEqual(OAI_EXPECTED);
  });

  it('requesty: nested OAI tools', () => {
    expect(requestyTools(TOOLS)).toEqual(OAI_EXPECTED);
  });

  it('ollama: nested OAI tools', () => {
    expect(ollamaTools(TOOLS)).toEqual(OAI_EXPECTED);
  });

  it('llama-server + oai-compat: share the nested OAI encoder', () => {
    expect(llamaServerTools(TOOLS)).toEqual(OAI_EXPECTED);
    expect(oaiCompatTools(TOOLS)).toEqual(OAI_EXPECTED);
    // All OAI presets re-export the one shared encoder.
    expect(llamaServerTools).toBe(oaiCompatTools);
    expect(ollamaTools).toBe(oaiCompatTools);
    expect(openrouterTools).toBe(oaiCompatTools);
    expect(requestyTools).toBe(oaiCompatTools);
  });

  it('anthropic: name/description/input_schema (undefined when empty)', () => {
    expect(toAnthropicTools(TOOLS)).toEqual([
      {
        name: 'search_docs',
        description: 'Search the documentation',
        input_schema: {
          type: 'object',
          properties: { query: { type: 'string', description: 'the query' } },
          required: ['query'],
        },
      },
    ]);
    expect(toAnthropicTools([])).toBeUndefined();
  });

  it('gemini: functionDeclarations from the nested ToolSpec', async () => {
    const req: ModelRequest = {
      messages: [{ role: 'user', text: 'hi' }],
      tools: TOOLS,
      toolUseEnabled: true,
    };
    const body = JSON.parse(
      await buildGeminiRequest({ apiKey: 'sk-test', model: 'gemini-3.5-flash' }, req).text(),
    ) as {
      tools?: {
        functionDeclarations: { name: string; description: string; parameters: unknown }[];
      }[];
    };
    const decls = body.tools?.[0]?.functionDeclarations;
    expect(decls?.[0]?.name).toBe('search_docs');
    expect(decls?.[0]?.description).toBe('Search the documentation');
    // parameters survive sanitizeGeminiSchema (basic JSON-schema is preserved).
    expect(decls?.[0]?.parameters).toMatchObject({
      type: 'object',
      properties: { query: { type: 'string' } },
    });
  });

  it('gemini: preserves typed anyOf value schema in ui_act-shaped functionDeclarations', async () => {
    const uiActTool: ToolSpec = {
      type: 'function',
      function: {
        name: 'ui_act',
        description: 'Execute UI steps',
        parameters: {
          type: 'object',
          properties: {
            rev: { type: 'integer' },
            steps: {
              type: 'array',
              items: {
                type: 'object',
                properties: {
                  kind: { type: 'string', enum: ['fill', 'setValue', 'select'] },
                  value: {
                    description:
                      'Text string (fill), string/number (setValue), or option string/string[] (select).',
                    anyOf: [
                      { type: 'string' },
                      { type: 'number' },
                      { type: 'array', items: { type: 'string' } },
                    ],
                  },
                },
                required: ['kind'],
              },
            },
          },
          required: ['rev', 'steps'],
        },
      },
    };
    const req: ModelRequest = {
      messages: [{ role: 'user', text: 'fill input' }],
      tools: [uiActTool],
      toolUseEnabled: true,
    };
    const body = JSON.parse(
      await buildGeminiRequest({ apiKey: 'sk-test', model: 'gemini-2.5-flash' }, req).text(),
    ) as {
      tools?: {
        functionDeclarations: {
          name: string;
          parameters: {
            properties: {
              steps: {
                items: {
                  properties: {
                    value: { description?: string; anyOf?: unknown[] };
                  };
                };
              };
            };
          };
        }[];
      }[];
    };
    const valueSchema =
      body.tools?.[0]?.functionDeclarations[0]?.parameters.properties.steps.items.properties.value;
    expect(valueSchema?.anyOf).toEqual([
      { type: 'string' },
      { type: 'number' },
      { type: 'array', items: { type: 'string' } },
    ]);
  });
});
