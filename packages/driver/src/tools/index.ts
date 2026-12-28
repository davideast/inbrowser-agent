import {
  DriverError,
  type DriverTool,
  type DriverToolExecutionContext,
  type DriverToolResult,
  type PageDriver,
} from '../types.js';
import {
  formatActResultYaml,
  formatCaptureResultYaml,
  formatEvalResultYaml,
  formatObservationYaml,
  formatToolErrorYaml,
  formatValidationErrorYaml,
} from './format.js';
import {
  UI_ACT_SCHEMA,
  UI_CAPTURE_SCHEMA,
  UI_EVAL_SCHEMA,
  UI_OBSERVE_SCHEMA,
  type UiActInput,
  type UiCaptureInput,
  type UiEvalInput,
  type UiObserveInput,
  parseUiActArgs,
  parseUiCaptureArgs,
  parseUiEvalArgs,
  parseUiObserveArgs,
} from './schemas.js';

export {
  formatActResultYaml,
  formatCaptureResultYaml,
  formatEvalResultYaml,
  formatObservationYaml,
  UI_ACT_SCHEMA,
  UI_CAPTURE_SCHEMA,
  UI_EVAL_SCHEMA,
  UI_OBSERVE_SCHEMA,
  type UiActInput,
  type UiCaptureInput,
  type UiEvalInput,
  type UiObserveInput,
};

export interface CreateDriverToolsOptions {
  readonly allowEval?: boolean;
  readonly maxYamlChars?: number;
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function encodeBase64(bytes: Uint8Array): string {
  const len = bytes.byteLength;
  if (len === 0) return '';
  const chunks: string[] = [];
  const step = 3 * 4096;
  for (let start = 0; start < len; start += step) {
    const end = Math.min(len, start + step);
    let out = '';
    for (let i = start; i < end; i += 3) {
      const b0 = bytes[i] ?? 0;
      const has1 = i + 1 < len;
      const has2 = i + 2 < len;
      const b1 = has1 ? (bytes[i + 1] ?? 0) : 0;
      const b2 = has2 ? (bytes[i + 2] ?? 0) : 0;
      const triple = (b0 << 16) | (b1 << 8) | b2;
      out +=
        BASE64_ALPHABET[(triple >>> 18) & 0x3f]! +
        BASE64_ALPHABET[(triple >>> 12) & 0x3f]! +
        (has1 ? BASE64_ALPHABET[(triple >>> 6) & 0x3f]! : '=') +
        (has2 ? BASE64_ALPHABET[triple & 0x3f]! : '=');
    }
    chunks.push(out);
  }
  return chunks.join('');
}

export function createDriverTools(
  driver: PageDriver,
  options?: CreateDriverToolsOptions,
): DriverTool[] {
  const maxYamlChars = options?.maxYamlChars;
  const allowEval = options?.allowEval === true;

  const observeTool: DriverTool = {
    name: 'ui_observe',
    description:
      'Observe the live UI semantic tree, element refs, media/canvas state, and drained console/page/network/compile diagnostics.',
    parameters: UI_OBSERVE_SCHEMA,
    parallelSafe: false,
    pure: false,
    async execute(rawArgs: unknown, ctx?: DriverToolExecutionContext): Promise<DriverToolResult> {
      const parsed = parseUiObserveArgs(rawArgs);
      if (!parsed.ok) {
        return { ok: false, summary: formatValidationErrorYaml(parsed.error) };
      }
      try {
        const hasOptions =
          parsed.value.scope !== undefined ||
          parsed.value.includeAllText !== undefined ||
          ctx?.signal !== undefined;
        const snapshot = await driver.observe(
          hasOptions
            ? {
                ...(parsed.value.scope !== undefined ? { scope: parsed.value.scope } : {}),
                ...(parsed.value.includeAllText !== undefined
                  ? { includeAllText: parsed.value.includeAllText }
                  : {}),
                ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
              }
            : undefined,
        );
        return {
          ok: true,
          summary: formatObservationYaml(snapshot, maxYamlChars),
          data: snapshot,
          omitDataFromModel: true,
        };
      } catch (err) {
        return { ok: false, summary: formatToolErrorYaml(err) };
      }
    },
  };

  const actTool: DriverTool = {
    name: 'ui_act',
    description:
      'Execute a transactional batch of UI steps in 1 RTT against a snapshot revision and return the compact diff plus diagnostics.',
    parameters: UI_ACT_SCHEMA,
    parallelSafe: false,
    pure: false,
    async execute(rawArgs: unknown, ctx?: DriverToolExecutionContext): Promise<DriverToolResult> {
      const parsed = parseUiActArgs(rawArgs);
      if (!parsed.ok) {
        return { ok: false, summary: formatValidationErrorYaml(parsed.error) };
      }
      try {
        const result = await driver.act({
          rev: parsed.value.rev,
          steps: parsed.value.steps,
          ...(parsed.value.timeoutMs !== undefined ? { timeoutMs: parsed.value.timeoutMs } : {}),
          ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        return {
          ok: result.interruptedReason === undefined,
          summary: formatActResultYaml(result, maxYamlChars),
          data: result,
          omitDataFromModel: true,
        };
      } catch (err) {
        return { ok: false, summary: formatToolErrorYaml(err) };
      }
    },
  };

  const captureTool: DriverTool = {
    name: 'ui_capture',
    description:
      'Capture a visual screenshot (viewport or element target) or start/stop viewport video recording.',
    parameters: UI_CAPTURE_SCHEMA,
    parallelSafe: false,
    pure: false,
    async execute(rawArgs: unknown, ctx?: DriverToolExecutionContext): Promise<DriverToolResult> {
      const parsed = parseUiCaptureArgs(rawArgs);
      if (!parsed.ok) {
        return { ok: false, summary: formatValidationErrorYaml(parsed.error) };
      }
      try {
        const captureResult = await driver.capture({
          ...parsed.value,
          ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        const images =
          captureResult.bytes instanceof Uint8Array &&
          captureResult.bytes.byteLength > 0 &&
          captureResult.mimeType.startsWith('image/')
            ? [
                {
                  mimeType: captureResult.mimeType,
                  data: encodeBase64(captureResult.bytes),
                  label: `screenshot ${captureResult.width}x${captureResult.height}`,
                },
              ]
            : undefined;
        return {
          ok: true,
          summary: formatCaptureResultYaml(captureResult),
          data: captureResult,
          ...(images ? { images } : {}),
          omitDataFromModel: true,
        };
      } catch (err) {
        return { ok: false, summary: formatToolErrorYaml(err) };
      }
    },
  };

  if (!allowEval) {
    return [observeTool, actTool, captureTool];
  }

  const evalTool: DriverTool = {
    name: 'ui_eval',
    description:
      'Evaluate a JavaScript expression inside the live guest page and return its sanitized value plus drained diagnostics.',
    parameters: UI_EVAL_SCHEMA,
    parallelSafe: false,
    pure: false,
    async execute(rawArgs: unknown, ctx?: DriverToolExecutionContext): Promise<DriverToolResult> {
      if (!driver.capabilities.allowEval) {
        return {
          ok: false,
          summary: formatToolErrorYaml(
            new DriverError(
              'DRIVER_EVAL_DISABLED',
              'JavaScript evaluation is disabled on this PageDriver (capabilities.allowEval is false).',
            ),
          ),
        };
      }
      const parsed = parseUiEvalArgs(rawArgs);
      if (!parsed.ok) {
        return { ok: false, summary: formatValidationErrorYaml(parsed.error) };
      }
      try {
        const evalResult = await driver.eval({
          expression: parsed.value.expression,
          ...(parsed.value.timeoutMs !== undefined ? { timeoutMs: parsed.value.timeoutMs } : {}),
          ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
        });
        return {
          ok: true,
          summary: formatEvalResultYaml(evalResult, maxYamlChars),
          data: evalResult,
          omitDataFromModel: true,
        };
      } catch (err) {
        return { ok: false, summary: formatToolErrorYaml(err) };
      }
    },
  };

  return [observeTool, actTool, captureTool, evalTool];
}
