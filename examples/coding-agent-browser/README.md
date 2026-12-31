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

Open `http://127.0.0.1:5178/` and click **Run autonomous bug-fix demo** (works offline with zero API keys), or paste a BYOK OpenRouter or Gemini API key to send your own prompts. Add `?npm=1` to opt into `createNpmPackageService` (`package_install` against `https://registry.npmjs.org`).

## What the autonomous demo loop proves

1. Runs `node --test tasks.test.mjs` via `bash` and observes the failing `toggleTask()` assertion.
2. Inspects the live preview with `ui_observe`, adds a task and clicks **Complete** via `ui_act`, confirming the UI bug, and saves a before-fix PNG screenshot via `ui_capture`.
3. Automatically saves a `before-edit` checkpoint via `sandbox.checkpoints.create()`.
4. Reads and edits `/app/tasks.mjs` to flip `done` between `0` and `1`.
5. Re-runs `node --test tasks.test.mjs` and confirms all tests pass.
6. Restarts the preview server via `restart_preview`, re-attaches `@inbrowser/driver`, clicks **Complete** via `ui_act`, verifies the live UI updates to `Open tasks: 1 / 2`, and captures an after-fix PNG screenshot.
7. Clicking **Restore checkpoint** rolls back `/app` and restarts the preview to the pre-edit state.

## 3-origin isolated mode (recommended for untrusted prompts or code)

By default the demo boots a same-origin `BrowserContainer` so `vite dev` works with zero extra servers. For untrusted BYOK prompts or user-authored code, pass a cross-origin sandbox host URL via query string:

```text
https://app.example.com/?sandbox=https://sandbox.example-usercontent.com/sandbox.html
```

In 3-origin mode the controller boots `SandboxContainer.boot(sandboxUrl)` and sets `sandbox="allow-scripts allow-same-origin allow-forms"` on the preview iframe. Host the three tiers on mutually distinct origins (use a separate eTLD+1 for sandbox and preview origins to prevent same-site cookie tossing):

| Tier | Example origin | Required files | Required headers |
| --- | --- | --- | --- |
| App host | `https://app.example.com` | Built `examples/coding-agent-browser/dist/` | `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp` |
| Sandbox host | `https://sandbox.example-usercontent.com` | `@inbrowser/node/assets/*` plus `sandbox.html` calling `installSandboxHost({ allowedParentOrigins: ['https://app.example.com'], bootOptions: { preview: { origin: 'https://{container}-{port}.preview.example-usercontent.com', embedderPolicy: 'require-corp' } } })` | `Cross-Origin-Opener-Policy: same-origin`, `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`; add `Content-Security-Policy: worker-src 'self' blob:; object-src 'none'; base-uri 'none'` on `kernel.js` / `process.js` / `sync-wait-worker.js` |
| Wildcard preview | `https://{container}-{port}.preview.example-usercontent.com` | `@inbrowser/node/preview-origin/*` (`/__inbrowser_preview_sw.js`, `/__inbrowser__/bridge.html`, and `503` fallback `/__inbrowser__/unavailable.html`) | `Cross-Origin-Embedder-Policy: require-corp`, `Cross-Origin-Resource-Policy: cross-origin`, `Cache-Control: no-store` |

Never derive `allowedParentOrigins` or privileged `bootOptions` from `location.search` or `document.referrer` inside production `sandbox.html`; hardcode them or serve them from trusted sandbox-origin config. Add `connect-src` CSP rules on the sandbox host if you want to restrict outbound raw `fetch()` from guest Workers.

On the preview iframe, `allow-same-origin` is safe because the preview URL is cross-origin relative to both the app and sandbox origins, and it is required so `__inbrowser_preview_sw.js` can control navigations and subresources while denying top-level navigation, popups, and modals.
