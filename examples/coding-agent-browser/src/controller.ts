import {
  type SessionEvent,
  type ToolHandler,
  createAgentSession,
  createDispatch,
  createMetricsCollector,
  createReactLoopStrategy,
  createToolRegistry,
} from '@inbrowser/agent';
import { createSandboxAgentTools } from '@inbrowser/agent/sandbox';
import { type CaptureResult, type PageDriver, connectContainerPreview } from '@inbrowser/driver';
import { createDriverTools } from '@inbrowser/driver/tools';
import type { ModelClient } from '@inbrowser/model';
import { BrowserContainer, type ContainerProcess, SandboxContainer } from '@inbrowser/node';
import type { SandboxCheckpoint, SandboxEvent } from '@inbrowser/sandbox';
import {
  type NodeSandbox,
  createNodeSandbox,
  createNpmPackageService,
} from '@inbrowser/sandbox/node';
import { createScriptedBugfixModelClient } from './demo-model.js';
import { STARTER_APP_PORT, createStarterAppFiles } from './template.js';

export interface TimelineEntry {
  readonly id: number;
  readonly source: 'agent' | 'sandbox' | 'host';
  readonly kind: string;
  readonly summary: string;
  readonly ok?: boolean;
  readonly timestamp: number;
}

export interface CapturedFrame {
  readonly label: string;
  readonly mimeType: string;
  readonly width: number;
  readonly height: number;
  readonly dataUrl: string;
}

export interface AgentTurnSummary {
  readonly text: string;
  readonly error?: string;
  readonly toolResults: ReadonlyArray<{
    readonly name: string;
    readonly ok: boolean;
    readonly summary: string;
  }>;
  readonly checkpoints: readonly SandboxCheckpoint[];
  readonly captures: readonly CapturedFrame[];
}

export interface ConsumedSessionTurn {
  readonly text: string;
  readonly error?: string;
  readonly toolResults: ReadonlyArray<{
    readonly name: string;
    readonly ok: boolean;
    readonly summary: string;
  }>;
}

export async function consumeSessionEvents(
  events: AsyncIterable<SessionEvent>,
  hooks: {
    readonly onRecord?: (kind: string, summary: string, ok?: boolean) => void;
    readonly onCaptureResult?: (data: unknown) => void;
  } = {},
): Promise<ConsumedSessionTurn> {
  const namesByCallId = new Map<string, string>();
  const toolResults: Array<{ name: string; ok: boolean; summary: string }> = [];
  const errors: string[] = [];
  let text = '';

  for await (const ev of events) {
    if (ev.kind === 'text') {
      text += ev.chunk;
    } else if (ev.kind === 'tool_started') {
      namesByCallId.set(ev.callId, ev.name);
      hooks.onRecord?.('tool_started', `${ev.name}(${JSON.stringify(ev.args)})`);
    } else if (ev.kind === 'tool_finished') {
      const name = namesByCallId.get(ev.callId) ?? ev.callId;
      toolResults.push({
        name,
        ok: ev.result.ok,
        summary: ev.result.summary,
      });
      hooks.onRecord?.(
        'tool_finished',
        `${name}: ${ev.result.summary.slice(0, 140)}`,
        ev.result.ok,
      );
      if (name === 'ui_capture' && ev.result.ok && ev.result.data) {
        hooks.onCaptureResult?.(ev.result.data);
      }
    } else if (ev.kind === 'error') {
      const formatted = ev.code ? `${ev.code}: ${ev.message}` : ev.message;
      errors.push(formatted);
      hooks.onRecord?.('error', formatted, false);
    }
  }

  if (text) {
    hooks.onRecord?.('answer', text);
  }

  const error = errors.length > 0 ? errors.join('\n') : undefined;
  return {
    text,
    ...(error !== undefined ? { error } : {}),
    toolResults,
  };
}

export type CodingAgentContainer = BrowserContainer | SandboxContainer;

export type CodingAgentIsolationMode = 'browser' | 'sandbox';

export interface CodingAgentControllerOptions {
  readonly iframe: HTMLIFrameElement;
  readonly assetBaseURL?: string;
  /**
   * Optional cross-origin sandbox host URL (e.g. `https://sandbox.example.com/sandbox.html`).
   * When provided, boots a 3-origin `SandboxContainer` and applies
   * `sandbox="allow-scripts allow-same-origin allow-forms"` to the preview iframe.
   */
  readonly sandboxUrl?: string;
  /**
   * Opt-in flag enabling `createNpmPackageService` (`package_install` tool)
   * against `https://registry.npmjs.org`. Off by default so the demo runs offline.
   */
  readonly enableNpmPackages?: boolean;
  /** Optional custom `fetch` passed to `createNpmPackageService`. */
  readonly packagesFetch?: typeof globalThis.fetch;
  readonly onTimeline?: (entry: TimelineEntry) => void;
  readonly onCapture?: (frame: CapturedFrame) => void;
  readonly onStateChange?: () => void;
}

export interface CodingAgentController {
  readonly mode: CodingAgentIsolationMode;
  readonly container: CodingAgentContainer;
  readonly sandbox: NodeSandbox<CodingAgentContainer>;
  readonly previewUrl: string;
  readonly timeline: readonly TimelineEntry[];
  readonly captures: readonly CapturedFrame[];
  runPrompt(prompt: string, modelClient?: ModelClient): Promise<AgentTurnSummary>;
  runDemoBugfix(): Promise<AgentTurnSummary>;
  restartPreview(): Promise<string>;
  restoreLatestCheckpoint(): Promise<boolean>;
  readWorkspaceFiles(): Promise<Record<string, string>>;
  dispose(): Promise<void>;
}

const INSPECTED_FILES = ['/app/tasks.mjs', '/app/tasks.test.mjs', '/app/server.mjs'] as const;

function bytesToDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return `data:${mimeType};base64,${btoa(binary)}`;
}

async function waitForListening(
  proc: ContainerProcess,
  token: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let exited = false;
  let exitCode = 0;
  void proc.exit.then((code) => {
    exited = true;
    exitCode = code;
  });
  while (Date.now() < deadline) {
    if (proc.stdoutText.includes(token)) return;
    if (exited) {
      throw new Error(
        `Preview server exited early (${exitCode}): ${proc.stderrText || proc.stdoutText}`,
      );
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Preview server did not emit ${token} within ${timeoutMs}ms`);
}

export async function createCodingAgentController(
  options: CodingAgentControllerOptions,
): Promise<CodingAgentController> {
  const timeline: TimelineEntry[] = [];
  const captures: CapturedFrame[] = [];
  let seq = 0;

  function record(
    source: TimelineEntry['source'],
    kind: string,
    summary: string,
    ok?: boolean,
  ): void {
    const entry: TimelineEntry = {
      id: ++seq,
      source,
      kind,
      summary,
      ...(ok !== undefined ? { ok } : {}),
      timestamp: Date.now(),
    };
    timeline.push(entry);
    options.onTimeline?.(entry);
    options.onStateChange?.();
  }

  const sandboxUrl = options.sandboxUrl?.trim() || undefined;
  const mode: CodingAgentIsolationMode = sandboxUrl ? 'sandbox' : 'browser';
  if (sandboxUrl) {
    // Distinct preview origins allow `allow-same-origin` for preview SW control
    // without granting access to the parent app or sandbox origins.
    options.iframe.setAttribute('sandbox', 'allow-scripts allow-same-origin allow-forms');
    record('host', 'boot', `Booting 3-origin SandboxContainer from ${sandboxUrl}...`);
  } else {
    options.iframe.removeAttribute('sandbox');
    record('host', 'boot', 'Booting @inbrowser/node BrowserContainer...');
  }
  const container: CodingAgentContainer = sandboxUrl
    ? await SandboxContainer.boot(sandboxUrl)
    : await BrowserContainer.boot({
        assetBaseURL: options.assetBaseURL ?? '/',
      });
  await container.mount(createStarterAppFiles());
  const npmPackages = options.enableNpmPackages
    ? createNpmPackageService({
        container,
        cwd: '/app',
        ...(options.packagesFetch ? { fetch: options.packagesFetch } : {}),
      })
    : undefined;
  const sandbox = await createNodeSandbox<CodingAgentContainer>({
    container,
    cwd: '/app',
    preview: { port: STARTER_APP_PORT },
    ...(npmPackages ? { services: { packages: npmPackages } } : {}),
  });
  if (npmPackages) {
    record('host', 'packages', 'Enabled opt-in npm package_install (registry.npmjs.org)');
  }

  sandbox.on((ev: SandboxEvent) => {
    if (ev.type === 'file') {
      record('sandbox', 'file', `${ev.event.type} ${ev.event.path}`);
    } else if (ev.type === 'checkpoint:create') {
      record(
        'sandbox',
        'checkpoint:create',
        `Checkpoint saved: ${ev.checkpoint.label ?? ev.checkpoint.id}`,
      );
    } else if (ev.type === 'checkpoint:restore') {
      record(
        'sandbox',
        'checkpoint:restore',
        `Checkpoint restored: ${ev.checkpoint.label ?? ev.checkpoint.id}`,
      );
    } else if (ev.type === 'port') {
      record('sandbox', 'port', `Port ${ev.port.port} exposed at ${ev.port.url ?? ''}`);
    }
  });

  let serverProc: ContainerProcess | null = null;
  let driver: PageDriver | null = null;
  let previewUrl = '';
  let disposed = false;

  async function startAndConnectPreview(): Promise<string> {
    if (driver) {
      driver.dispose();
      driver = null;
    }
    if (serverProc) {
      await serverProc.kill().catch(() => undefined);
      await serverProc.exit.catch(() => undefined);
      serverProc = null;
    }
    container.unpreview(STARTER_APP_PORT);

    const proc = (await sandbox.spawn('node', ['server.mjs'])) as ContainerProcess;
    serverProc = proc;
    await waitForListening(proc, `TASK_BOARD_LISTENING:${STARTER_APP_PORT}`);

    const connected = await connectContainerPreview(container, STARTER_APP_PORT, {
      iframe: options.iframe,
      unpreviewOnDispose: false,
    });
    driver = connected.driver;
    previewUrl = connected.previewUrl;
    sandbox.emit({
      type: 'port',
      port: {
        id: `port-${STARTER_APP_PORT}`,
        port: STARTER_APP_PORT,
        url: previewUrl,
        metadata: { containerId: container.id, driverConnected: true },
      },
    });
    record('host', 'preview', `Connected @inbrowser/driver to ${previewUrl}`);
    return previewUrl;
  }

  await startAndConnectPreview();

  function buildRegistry(): ReturnType<typeof createToolRegistry> {
    const registry = createToolRegistry();
    const sandboxTools = createSandboxAgentTools(sandbox);
    for (const tool of sandboxTools.list()) {
      // Automatically create a safety checkpoint before the first file edit.
      if (tool.name === 'edit' || tool.name === 'write') {
        const original = tool;
        registry.register({
          ...original,
          async execute(args, ctx) {
            await sandbox.checkpoints.create({
              label: `before-${original.name}`,
              reason: 'before-tool',
            });
            return original.execute(args, ctx);
          },
        });
      } else {
        registry.register(tool);
      }
    }

    const restartPreviewTool: ToolHandler = {
      name: 'restart_preview',
      description:
        'Restart the Node HTTP preview server after editing server or database code and reconnect @inbrowser/driver.',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      pure: false,
      parallelSafe: false,
      async execute() {
        const url = await startAndConnectPreview();
        return {
          ok: true,
          summary: `restarted preview server at ${url}`,
          data: { port: STARTER_APP_PORT, url },
        };
      },
    };
    registry.register(restartPreviewTool);

    // Delegate live driver tools through the current `driver` reference so
    // `restart_preview` transparently rebinds `ui_observe` / `ui_act` / `ui_capture`.
    const driverToolProxy: PageDriver = {
      get capabilities() {
        if (!driver) throw new Error('Preview driver is not connected');
        return driver.capabilities;
      },
      observe(observeOpts) {
        if (!driver) throw new Error('Preview driver is not connected');
        return driver.observe(observeOpts);
      },
      act(actOpts) {
        if (!driver) throw new Error('Preview driver is not connected');
        return driver.act(actOpts);
      },
      capture(captureOpts) {
        if (!driver) throw new Error('Preview driver is not connected');
        return driver.capture(captureOpts);
      },
      eval(evalOpts) {
        if (!driver) throw new Error('Preview driver is not connected');
        return driver.eval(evalOpts);
      },
      dispose() {
        driver?.dispose();
      },
    };
    for (const tool of createDriverTools(driverToolProxy)) {
      registry.register(tool);
    }

    return registry;
  }

  async function runPrompt(
    prompt: string,
    modelClient: ModelClient = createScriptedBugfixModelClient(),
  ): Promise<AgentTurnSummary> {
    if (disposed) throw new Error('Controller has been disposed');
    const registry = buildRegistry();
    const session = createAgentSession({
      strategy: createReactLoopStrategy(),
      llm: modelClient,
      tools: createDispatch(registry),
      toolList: registry.list(),
      toolContext: () => ({ signal: new AbortController().signal }),
      systemPromptBuilder: () =>
        [
          'You are an in-browser coding agent debugging a full-stack Node.js + SQLite web app in /app.',
          sandbox.capabilities.packages
            ? 'Use bash (`node --test tasks.test.mjs`), read, edit, package_install, restart_preview, ui_observe, ui_act, and ui_capture to diagnose, fix, and verify the live UI.'
            : 'Use bash (`node --test tasks.test.mjs`), read, edit, restart_preview, ui_observe, ui_act, and ui_capture to diagnose, fix, and verify the live UI.',
        ].join(' '),
      metrics: createMetricsCollector(),
      history: [],
    });

    record('agent', 'prompt', prompt);
    const turn = await consumeSessionEvents(
      session.submit(prompt, new AbortController().signal) as AsyncIterable<SessionEvent>,
      {
        onRecord: (kind, summary, ok) => record('agent', kind, summary, ok),
        onCaptureResult: (data) => {
          const cap = data as CaptureResult;
          if (cap.bytes instanceof Uint8Array && cap.bytes.byteLength > 0) {
            const frame: CapturedFrame = {
              label: `Capture #${captures.length + 1} (${cap.width}x${cap.height})`,
              mimeType: cap.mimeType,
              width: cap.width,
              height: cap.height,
              dataUrl: bytesToDataUrl(cap.bytes, cap.mimeType),
            };
            captures.push(frame);
            options.onCapture?.(frame);
            options.onStateChange?.();
          }
        },
      },
    );

    return {
      ...turn,
      checkpoints: sandbox.checkpoints.list(),
      captures: [...captures],
    };
  }

  return {
    mode,
    container,
    sandbox,
    get previewUrl() {
      return previewUrl;
    },
    timeline,
    captures,
    runPrompt,
    runDemoBugfix() {
      return runPrompt(
        'Investigate why completing a task does not work: run the test suite, reproduce in the live preview with ui_observe/ui_act/ui_capture, fix tasks.mjs, re-run tests, restart the preview, and verify the fix in the live UI.',
        createScriptedBugfixModelClient(),
      );
    },
    restartPreview: startAndConnectPreview,
    async restoreLatestCheckpoint() {
      const latest = sandbox.checkpoints.latest();
      if (!latest) return false;
      await sandbox.checkpoints.restore(latest.id);
      await startAndConnectPreview();
      return true;
    },
    async readWorkspaceFiles() {
      const out: Record<string, string> = {};
      for (const file of INSPECTED_FILES) {
        out[file] = await sandbox.fs.promises.readFile(file, 'utf8');
      }
      return out;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      driver?.dispose();
      driver = null;
      if (serverProc) {
        await serverProc.kill().catch(() => undefined);
        serverProc = null;
      }
      sandbox.destroy();
      await container.teardown();
    },
  };
}
