# Full-Stack Coding Agent (Browser)

Flagship end-to-end example combining the full `@inbrowser` stack in a single browser tab:

- **`@inbrowser/node`**: boots a Web Worker Node.js `24.23` container running a real `node:http` + `node:sqlite` Task Board server and `node:test` test suite.
- **`@inbrowser/sandbox/node`**: adapts `BrowserContainer` into the `Sandbox` contract (`fs`, `runtime.run`, structured events, and automatic pre-edit checkpoints).
- **`@inbrowser/driver`**: attaches to the live preview `<iframe>` via `connectContainerPreview` and exposes `ui_observe`, `ui_act`, and `ui_capture` tools.
- **`@inbrowser/agent` + `@inbrowser/model`**: runs `createAgentSession` with both sandbox and UI-driver tools registered in one `ToolRegistry`.

## Run locally

From the monorepo root (after `bun run build`):

```bash
bun run --cwd examples/coding-agent-browser dev
```

Open `http://127.0.0.1:5178/` and click **Run autonomous bug-fix demo** (works offline with zero API keys), or paste a BYOK OpenRouter or Gemini API key to send your own prompts.

## What the autonomous demo loop proves

1. Runs `node --test tasks.test.mjs` via `bash` and observes the failing `toggleTask()` assertion.
2. Inspects the live preview with `ui_observe`, adds a task and clicks **Complete** via `ui_act`, confirming the UI bug, and saves a before-fix PNG screenshot via `ui_capture`.
3. Automatically saves a `before-edit` checkpoint via `sandbox.checkpoints.create()`.
4. Reads and edits `/app/tasks.mjs` to flip `done` between `0` and `1`.
5. Re-runs `node --test tasks.test.mjs` and confirms all tests pass.
6. Restarts the preview server via `restart_preview`, re-attaches `@inbrowser/driver`, clicks **Complete** via `ui_act`, verifies the live UI updates to `Open tasks: 1 / 2`, and captures an after-fix PNG screenshot.
7. Clicking **Restore checkpoint** rolls back `/app` and restarts the preview to the pre-edit state.
