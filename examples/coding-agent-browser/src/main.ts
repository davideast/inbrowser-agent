import type { ModelClient } from '@inbrowser/model';
import { geminiModelClient } from '@inbrowser/model/providers/gemini';
import { openrouterModelClient } from '@inbrowser/model/providers/openrouter';
import {
  type AgentTurnSummary,
  type CodingAgentController,
  createCodingAgentController,
} from './controller.js';
import './styles.css';

declare global {
  interface Window {
    __codingAgentApp?: {
      ready: Promise<void>;
      getController: () => CodingAgentController | null;
      getLastTurn: () => AgentTurnSummary | null;
    };
  }
}

const root = document.getElementById('app');
if (!root) throw new Error('Missing #app mount root');

root.innerHTML = `
  <div class="shell">
    <header class="topbar">
      <h1>@inbrowser Full-Stack Coding Agent</h1>
      <span id="isolation-mode" class="badge" data-testid="isolation-mode">same-origin</span>
      <span id="status" class="badge" data-state="booting" data-testid="status">Booting container...</span>
    </header>
    <main class="workspace">
      <section class="pane">
        <div class="card">
          <h2>Autonomous Loop</h2>
          <div class="controls">
            <button id="run-demo" data-testid="run-demo" disabled>Run autonomous bug-fix demo</button>
            <button id="restore-cp" class="secondary" data-testid="restore-cp" disabled>Restore checkpoint</button>
            <button id="restart-srv" class="secondary" data-testid="restart-srv" disabled>Restart preview</button>
          </div>
          <div class="byok-row">
            <select id="provider" aria-label="Model provider">
              <option value="openrouter">OpenRouter</option>
              <option value="gemini">Gemini</option>
            </select>
            <input id="api-key" type="password" placeholder="Optional BYOK API key" autocomplete="off" />
            <input id="model-id" value="anthropic/claude-3.5-sonnet" placeholder="Model ID" />
          </div>
          <div class="prompt-row">
            <input id="prompt" placeholder="Ask the agent to modify the app (requires BYOK key)..." />
            <button id="run-prompt" class="secondary" disabled>Send</button>
          </div>
          <p id="answer" class="answer" data-testid="answer"></p>
        </div>

        <div class="card">
          <h2>Timeline (<span id="timeline-count">0</span>)</h2>
          <ul id="timeline" class="timeline" data-testid="timeline"></ul>
        </div>

        <div class="card">
          <h2>Driver Captures (<span id="capture-count" data-testid="capture-count">0</span>)</h2>
          <div id="captures" class="captures" data-testid="captures"></div>
        </div>
      </section>

      <section class="pane">
        <div class="card">
          <h2>Live Preview (<span id="preview-url" data-testid="preview-url">starting...</span>)</h2>
          <iframe id="preview" class="preview-frame" data-testid="preview-frame" title="Live @inbrowser/node preview"></iframe>
        </div>

        <div class="card">
          <h2>Workspace Files (/app)</h2>
          <div id="file-tabs" class="tabs"></div>
          <pre id="file-code" class="code" data-testid="file-code"></pre>
        </div>
      </section>
    </main>
  </div>
`;

const isolationModeEl = document.getElementById('isolation-mode') as HTMLSpanElement;
const statusEl = document.getElementById('status') as HTMLSpanElement;
const runDemoBtn = document.getElementById('run-demo') as HTMLButtonElement;
const restoreCpBtn = document.getElementById('restore-cp') as HTMLButtonElement;
const restartSrvBtn = document.getElementById('restart-srv') as HTMLButtonElement;
const runPromptBtn = document.getElementById('run-prompt') as HTMLButtonElement;
const providerEl = document.getElementById('provider') as HTMLSelectElement;
const apiKeyEl = document.getElementById('api-key') as HTMLInputElement;
const modelIdEl = document.getElementById('model-id') as HTMLInputElement;
const promptEl = document.getElementById('prompt') as HTMLInputElement;
const answerEl = document.getElementById('answer') as HTMLParagraphElement;
const timelineEl = document.getElementById('timeline') as HTMLUListElement;
const timelineCountEl = document.getElementById('timeline-count') as HTMLSpanElement;
const capturesEl = document.getElementById('captures') as HTMLDivElement;
const captureCountEl = document.getElementById('capture-count') as HTMLSpanElement;
const previewUrlEl = document.getElementById('preview-url') as HTMLSpanElement;
const previewFrame = document.getElementById('preview') as HTMLIFrameElement;
const fileTabsEl = document.getElementById('file-tabs') as HTMLDivElement;
const fileCodeEl = document.getElementById('file-code') as HTMLPreElement;

let controller: CodingAgentController | null = null;
let lastTurn: AgentTurnSummary | null = null;
let selectedFile = '/app/tasks.mjs';
let busy = false;

function setStatus(state: string, text: string): void {
  statusEl.dataset.state = state;
  statusEl.textContent = text;
}

function syncButtons(): void {
  const ready = controller !== null && !busy;
  runDemoBtn.disabled = !ready;
  restartSrvBtn.disabled = !ready;
  runPromptBtn.disabled = !ready;
  restoreCpBtn.disabled = !ready || (controller?.sandbox.checkpoints.list().length ?? 0) === 0;
}

function renderTimeline(): void {
  if (!controller) return;
  timelineCountEl.textContent = String(controller.timeline.length);
  timelineEl.innerHTML = '';
  for (const entry of controller.timeline) {
    const li = document.createElement('li');
    if (entry.ok !== undefined) li.dataset.ok = String(entry.ok);
    li.textContent = `[${entry.source}:${entry.kind}] ${entry.summary}`;
    timelineEl.append(li);
  }
  timelineEl.scrollTop = timelineEl.scrollHeight;
}

function renderCaptures(): void {
  if (!controller) return;
  captureCountEl.textContent = String(controller.captures.length);
  capturesEl.innerHTML = '';
  for (const frame of controller.captures) {
    const fig = document.createElement('figure');
    fig.className = 'capture-card';
    const img = document.createElement('img');
    img.src = frame.dataUrl;
    img.alt = frame.label;
    const cap = document.createElement('figcaption');
    cap.textContent = frame.label;
    fig.append(img, cap);
    capturesEl.append(fig);
  }
}

async function renderFiles(): Promise<void> {
  if (!controller) return;
  const files = await controller.readWorkspaceFiles();
  const paths = Object.keys(files);
  if (!files[selectedFile] && paths[0]) selectedFile = paths[0];
  fileTabsEl.innerHTML = '';
  for (const path of paths) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = path === selectedFile ? '' : 'secondary';
    btn.textContent = path.replace('/app/', '');
    btn.addEventListener('click', () => {
      selectedFile = path;
      void renderFiles();
    });
    fileTabsEl.append(btn);
  }
  fileCodeEl.textContent = files[selectedFile] ?? '';
}

function createByokClient(): ModelClient {
  const apiKey = apiKeyEl.value.trim();
  const model = modelIdEl.value.trim();
  if (!apiKey) {
    throw new Error('Enter a BYOK API key or click "Run autonomous bug-fix demo".');
  }
  if (providerEl.value === 'gemini') {
    return geminiModelClient({ apiKey, model: model || 'gemini-2.5-flash' });
  }
  return openrouterModelClient({ apiKey, model: model || 'anthropic/claude-3.5-sonnet' });
}

type BusyResult = { readonly state: string; readonly text: string } | undefined;

function applyTurnSummary(turn: AgentTurnSummary): BusyResult {
  lastTurn = turn;
  if (controller) previewUrlEl.textContent = controller.previewUrl;
  if (turn.error) {
    answerEl.textContent = turn.text ? `${turn.text}\n\nError: ${turn.error}` : turn.error;
    return { state: 'error', text: `Error: ${turn.error}` };
  }
  answerEl.textContent = turn.text;
  return undefined;
}

async function withBusy(label: string, fn: () => Promise<BusyResult>): Promise<void> {
  busy = true;
  setStatus('running', label);
  syncButtons();
  try {
    const outcome = await fn();
    if (outcome) {
      setStatus(outcome.state, outcome.text);
    } else {
      setStatus('ready', 'Ready');
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus('error', `Error: ${message}`);
    answerEl.textContent = message;
  } finally {
    busy = false;
    renderTimeline();
    renderCaptures();
    await renderFiles().catch(() => undefined);
    syncButtons();
  }
}

runDemoBtn.addEventListener('click', () => {
  void withBusy('Running autonomous bug-fix loop...', async () => {
    if (!controller) return undefined;
    return applyTurnSummary(await controller.runDemoBugfix());
  });
});

restoreCpBtn.addEventListener('click', () => {
  void withBusy('Restoring latest checkpoint...', async () => {
    if (!controller) return undefined;
    const restored = await controller.restoreLatestCheckpoint();
    answerEl.textContent = restored
      ? 'Restored checkpoint and restarted preview.'
      : 'No checkpoint available.';
    previewUrlEl.textContent = controller.previewUrl;
    return undefined;
  });
});

restartSrvBtn.addEventListener('click', () => {
  void withBusy('Restarting preview server...', async () => {
    if (!controller) return undefined;
    const url = await controller.restartPreview();
    previewUrlEl.textContent = url;
    return undefined;
  });
});

runPromptBtn.addEventListener('click', () => {
  const text = promptEl.value.trim();
  if (!text) return;
  void withBusy('Running agent prompt...', async () => {
    if (!controller) return undefined;
    const client = createByokClient();
    return applyTurnSummary(await controller.runPrompt(text, client));
  });
});

providerEl.addEventListener('change', () => {
  modelIdEl.value =
    providerEl.value === 'gemini' ? 'gemini-2.5-flash' : 'anthropic/claude-3.5-sonnet';
});

const params = new URLSearchParams(window.location.search);
const sandboxUrl = params.get('sandbox')?.trim() || undefined;
const enableNpmPackages = params.get('npm') === '1' || params.get('npm') === 'true';
const ready = (async () => {
  try {
    controller = await createCodingAgentController({
      iframe: previewFrame,
      assetBaseURL: '/',
      ...(sandboxUrl ? { sandboxUrl } : {}),
      ...(enableNpmPackages ? { enableNpmPackages: true } : {}),
      onTimeline: () => renderTimeline(),
      onCapture: () => renderCaptures(),
      onStateChange: () => syncButtons(),
    });
    isolationModeEl.textContent =
      controller.mode === 'sandbox' ? '3-origin sandbox' : 'same-origin';
    isolationModeEl.dataset.mode = controller.mode;
    previewUrlEl.textContent = controller.previewUrl;
    await renderFiles();
    setStatus('ready', 'Ready');
    syncButtons();
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    setStatus('error', `Boot failed: ${message}`);
    throw err;
  }
})();

window.__codingAgentApp = {
  ready,
  getController: () => controller,
  getLastTurn: () => lastTurn,
};
