import { spawn } from 'node:child_process';
import { writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium } from '@playwright/test';
import {
  DIAGNOSTIC_ENV,
  INITIAL_HEADING,
  MEMORY_ACCOUNTING_SUMMARY,
  PROCESS_ROLES,
  astroDevArgs,
  median,
  round,
  selectHostRendererPid,
  stripAnsi,
} from './bench-app-lib.ts';
import {
  CONTAINER_CHURN_METRICS,
  CONTAINER_CHURN_SETTLE_MS,
  CONTAINER_CHURN_SW_DRAIN_TIMEOUT_MS,
  CONTAINER_CHURN_WORKER_DRAIN_POLL_MS,
  CONTAINER_CHURN_WORKER_DRAIN_TIMEOUT_MS,
  EDIT_SESSION_METRICS,
  EDIT_SESSION_SETTLE_MS,
  FASTIFY_COUNT_PHASES,
  FASTIFY_GUEST_PORT,
  FASTIFY_LOAD_PHASES,
  FASTIFY_METRICS,
  FASTIFY_PAYLOAD_BYTES,
  FASTIFY_PAYLOAD_FIRST_BYTE,
  FASTIFY_PAYLOAD_LAST_BYTE,
  FASTIFY_READY_HEADING,
  FASTIFY_WARMUP_SPECS,
  PREVIEW_SW_SCRIPT_NAME,
  buildContainerChurnCountPhases,
  buildEditIndexAstro,
  buildEditSessionCountPhases,
  buildFastifyEchoBody,
  churnPhaseForRound,
  classifyPreviewServiceWorkers,
  editPhaseForIndex,
  isFastifyReadyLine,
  summarizeContainerChurnLatencies,
  summarizeContainerChurnMemoryCurve,
  summarizeEditMemoryCurve,
  summarizeEditSessionLatencies,
  summarizeHttpLoadPhase,
} from './bench-scenarios-lib.ts';

const FASTIFY_PHASE_TIMEOUT_MS = 120_000;
const POST_GC_TIMEOUT_MS = 10_000;
const POST_GC_SETTLE_MS = 200;
const POST_GC_SCOPE =
  'page-targets-only (host and preview page main threads via Playwright newCDPSession; excludes dedicated kernel/guest Workers and Service Workers)';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function withTimeout(promise, timeoutMs, label) {
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

function toPssCheckpoint(sample, { label, editIndex, includeInSlope, includeRenderer, elapsedMs }) {
  return {
    label,
    editIndex,
    includeInSlope,
    totalPssBytes: sample.totalPssBytes,
    rendererPssBytes: includeRenderer ? sample.byRole.renderer.pssBytes : null,
    rendererProcesses: includeRenderer ? sample.byRole.renderer.processes : null,
    swapPssBytes: sample.totalSwapPssBytes,
    rssBytes: sample.totalRssBytes,
    processCount: sample.processCount,
    elapsedMs: round(elapsedMs, 1),
  };
}

function cleanBaseNodeEnv() {
  return {
    PATH: process.env.PATH ?? '',
    HOME: process.env.HOME ?? os.homedir(),
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  };
}

// ---------------------------------------------------------------------------
// Scenario 1: Fastify HTTP server under load (`fastify`)
// ---------------------------------------------------------------------------

async function openFastifyClientPage(context, url, pageTimeoutMs, verbose) {
  const previewPage = await context.newPage();
  if (verbose) {
    previewPage.on('console', (msg) => console.log(`[preview ${msg.type()}] ${msg.text()}`));
    previewPage.on('pageerror', (err) =>
      console.log(`[preview pageerror] ${err.stack ?? err.message}`),
    );
  }
  const resp = await previewPage.goto(url, { waitUntil: 'load', timeout: pageTimeoutMs });
  const status = resp ? resp.status() : null;
  if (status !== 200) {
    await previewPage.close().catch(() => {});
    throw new Error(`Expected HTTP 200 from ${url}, got ${status}`);
  }
  await previewPage
    .locator('h1', { hasText: new RegExp(`^${FASTIFY_READY_HEADING}$`) })
    .waitFor({ state: 'visible', timeout: 30_000 });
  const crossOriginIsolated = await previewPage.evaluate(
    () => globalThis.crossOriginIsolated === true,
  );
  return { previewPage, crossOriginIsolated };
}

async function verifyFastifySchemaRejectsInvalid(previewPage) {
  const status = await withTimeout(
    previewPage.evaluate(async () => {
      const res = await fetch('/echo', {
        method: 'POST',
        cache: 'no-store',
        headers: {
          'content-type': 'application/json',
          'x-bench-req-id': 'warmup-invalid-0',
        },
        body: JSON.stringify({ seq: -1 }),
      });
      await res.text();
      return res.status;
    }),
    30_000,
    'Fastify invalid POST /echo check',
  );
  if (status !== 400) {
    throw new Error(`Expected HTTP 400 from invalid POST /echo, got ${status}`);
  }
}

async function runBrowserLoadPhase(previewPage, spec, echoTemplate) {
  const cfg = {
    id: spec.id,
    route: spec.route,
    requests: spec.requests,
    concurrency: spec.concurrency,
    echoTemplate,
    payloadBytes: FASTIFY_PAYLOAD_BYTES,
    payloadFirstByte: FASTIFY_PAYLOAD_FIRST_BYTE,
    payloadLastByte: FASTIFY_PAYLOAD_LAST_BYTE,
    timeoutMs: FASTIFY_PHASE_TIMEOUT_MS,
  };
  return withTimeout(
    previewPage.evaluate(async (c) => {
      const latenciesMs = new Array(c.requests);
      let nextIndex = 0;
      let bytesSent = 0;
      let bytesReceived = 0;
      let firstError = null;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), c.timeoutMs);

      async function runOne(idx) {
        const reqId = `${c.id}-${idx}`;
        if (c.route === 'json') {
          const t0 = performance.now();
          const res = await fetch('/json', {
            method: 'GET',
            cache: 'no-store',
            headers: { 'x-bench-req-id': reqId },
            signal: controller.signal,
          });
          const text = await res.text();
          latenciesMs[idx] = performance.now() - t0;
          if (res.status !== 200) {
            throw new Error(`${reqId}: GET /json status ${res.status} (expected 200)`);
          }
          const hdr = res.headers.get('x-bench-req-id');
          if (hdr !== reqId) {
            throw new Error(`${reqId}: GET /json header x-bench-req-id=${String(hdr)}`);
          }
          const data = JSON.parse(text);
          if (
            !data ||
            data.ok !== true ||
            data.reqId !== reqId ||
            data.route !== 'json' ||
            data.service !== 'fastify-http' ||
            !Array.isArray(data.items) ||
            data.items.length !== 4
          ) {
            throw new Error(`${reqId}: GET /json unexpected body: ${text.slice(0, 160)}`);
          }
          bytesReceived += text.length;
          return;
        }

        if (c.route === 'echo') {
          const body = JSON.stringify({
            seq: idx,
            kind: c.echoTemplate.kind,
            tags: c.echoTemplate.tags,
            meta: c.echoTemplate.meta,
            note: c.echoTemplate.note,
          });
          const t0 = performance.now();
          const res = await fetch('/echo', {
            method: 'POST',
            cache: 'no-store',
            headers: {
              'content-type': 'application/json',
              'x-bench-req-id': reqId,
            },
            body,
            signal: controller.signal,
          });
          const text = await res.text();
          latenciesMs[idx] = performance.now() - t0;
          if (res.status !== 201) {
            throw new Error(`${reqId}: POST /echo status ${res.status} (expected 201)`);
          }
          const hdr = res.headers.get('x-bench-req-id');
          if (hdr !== reqId) {
            throw new Error(`${reqId}: POST /echo header x-bench-req-id=${String(hdr)}`);
          }
          const data = JSON.parse(text);
          if (
            !data ||
            data.ok !== true ||
            data.reqId !== reqId ||
            !data.echo ||
            data.echo.seq !== idx ||
            data.echo.kind !== c.echoTemplate.kind ||
            data.echo.note !== c.echoTemplate.note ||
            !Array.isArray(data.echo.tags) ||
            data.echo.tags.length !== c.echoTemplate.tags.length ||
            data.echo.meta?.source !== c.echoTemplate.meta.source ||
            data.echo.meta?.version !== c.echoTemplate.meta.version ||
            data.echo.meta?.active !== c.echoTemplate.meta.active
          ) {
            throw new Error(`${reqId}: POST /echo body/reqId mismatch: ${text.slice(0, 160)}`);
          }
          bytesSent += body.length;
          bytesReceived += text.length;
          return;
        }

        if (c.route === 'payload') {
          const t0 = performance.now();
          const res = await fetch('/payload', {
            method: 'GET',
            cache: 'no-store',
            headers: { 'x-bench-req-id': reqId },
            signal: controller.signal,
          });
          const buf = await res.arrayBuffer();
          latenciesMs[idx] = performance.now() - t0;
          if (res.status !== 200) {
            throw new Error(`${reqId}: GET /payload status ${res.status} (expected 200)`);
          }
          const hdr = res.headers.get('x-bench-req-id');
          if (hdr !== reqId) {
            throw new Error(`${reqId}: GET /payload header x-bench-req-id=${String(hdr)}`);
          }
          if (buf.byteLength !== c.payloadBytes) {
            throw new Error(
              `${reqId}: GET /payload length ${buf.byteLength} (expected ${c.payloadBytes})`,
            );
          }
          const view = new Uint8Array(buf);
          if (view[0] !== c.payloadFirstByte || view[buf.byteLength - 1] !== c.payloadLastByte) {
            throw new Error(`${reqId}: GET /payload boundary byte mismatch`);
          }
          bytesReceived += buf.byteLength;
          return;
        }

        throw new Error(`Unknown route kind: ${c.route}`);
      }

      const phaseStart = performance.now();
      try {
        const workers = Array.from({ length: Math.min(c.concurrency, c.requests) }, async () => {
          while (firstError === null) {
            const idx = nextIndex++;
            if (idx >= c.requests) return;
            try {
              await runOne(idx);
            } catch (err) {
              if (firstError === null) {
                firstError = err instanceof Error ? err.message : String(err);
                controller.abort();
              }
              return;
            }
          }
        });
        await Promise.all(workers);
      } finally {
        clearTimeout(timer);
      }
      const totalMs = performance.now() - phaseStart;
      if (firstError !== null) {
        throw new Error(firstError);
      }
      return { totalMs, latenciesMs, bytesSent, bytesReceived };
    }, cfg),
    FASTIFY_PHASE_TIMEOUT_MS + 5000,
    `Fastify phase ${spec.id}`,
  );
}

function buildFastifyMetrics(serverReadyMs, loadPhases, memory) {
  const metrics = {
    server_ready: round(serverReadyMs, 2),
  };
  const timingsMs = {
    server_ready: round(serverReadyMs, 2),
  };
  for (const spec of FASTIFY_LOAD_PHASES) {
    const s = loadPhases[spec.id];
    metrics[`${spec.id}_total_ms`] = s.totalMs;
    metrics[`${spec.id}_rps`] = s.rps;
    metrics[`${spec.id}_p50_ms`] = s.p50Ms;
    metrics[`${spec.id}_p95_ms`] = s.p95Ms;
    metrics[`${spec.id}_p99_ms`] = s.p99Ms;
    timingsMs[spec.id] = s.totalMs;
  }
  metrics.peak_pss_bytes = memory ? memory.peakPssBytes : null;
  return { metrics, timingsMs };
}

export async function runFastifyTabTrial(
  harness,
  { label, distDir, servers, port, kind, memoryIntervalMs, verbose },
) {
  const collectCounts = kind === 'counts';
  const collectTiming = kind === 'timing';
  if (collectCounts) harness.assertInstrumentedDist(distDir);
  if (collectTiming) harness.assertProductionDist(distDir, label);

  servers.setDistDir(distDir);
  const loadBefore = harness.readLoadAvg();
  const trackMemory = collectTiming && harness.canSampleProcPss();
  const { browser, rootPid } = await harness.launchChromiumWithPid(trackMemory);
  const chromiumVersion = browser.version();
  const sampler = trackMemory ? harness.startPssSampler(rootPid, memoryIntervalMs) : null;
  const context = await browser.newContext();
  const page = await context.newPage();
  if (verbose) {
    page.on('console', (msg) => console.log(`[host ${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => console.log(`[host pageerror] ${err.stack ?? err.message}`));
  }

  const hostUrl = `http://localhost:${port}/`;
  const wasmUrl = servers.hasEsbuildWasm ? `http://localhost:${port}/esbuild.wasm` : null;
  const echoTemplate = buildFastifyEchoBody(0);
  const readyLine = `LISTENING http://127.0.0.1:${FASTIFY_GUEST_PORT}`;
  const tTrial = performance.now();

  try {
    sampler?.setPhase('boot_mount');
    await page.goto(hostUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => Boolean(window.bench), { timeout: 30_000 });
    const boot = await page.evaluate(
      (u) => window.bench.bootAndMount(u, { mountAstroHelpers: false }),
      wasmUrl,
    );
    if (boot.hasCounters !== collectCounts) {
      throw new Error(
        `Runtime counter mismatch for ${label}: expected hasCounters=${collectCounts}, got ${boot.hasCounters}`,
      );
    }

    sampler?.setPhase('server_ready');
    const started = await page.evaluate((cfg) => window.bench.startScript(cfg), {
      scriptPath: '/app/server.mjs',
      args: [String(FASTIFY_GUEST_PORT)],
      env: {},
      readyLine,
      readyPhase: 'server_ready',
      timeoutMs: harness.READY_TIMEOUT_MS,
      verbose,
    });

    // Warmup: open same-origin preview page, verify schema validation, warm each route.
    sampler?.setPhase('warmup');
    await page.evaluate(() => window.bench.beginPhase('warmup'));
    const previewUrl = await page.evaluate((p) => window.bench.preview(p), FASTIFY_GUEST_PORT);
    const { previewPage, crossOriginIsolated } = await openFastifyClientPage(
      context,
      previewUrl,
      harness.PAGE_TIMEOUT_MS,
      verbose,
    );
    await verifyFastifySchemaRejectsInvalid(previewPage);
    for (const wSpec of FASTIFY_WARMUP_SPECS) {
      await runBrowserLoadPhase(previewPage, wSpec, echoTemplate);
    }
    await page.evaluate(() => window.bench.endPhase());

    const beforeSample = sampler ? await sampler.snapshot() : null;
    const loadPhases = {};
    for (const spec of FASTIFY_LOAD_PHASES) {
      sampler?.setPhase(spec.id);
      await page.evaluate((p) => window.bench.beginPhase(p), spec.id);
      const raw = await runBrowserLoadPhase(previewPage, spec, echoTemplate);
      await page.evaluate(() => window.bench.endPhase());
      loadPhases[spec.id] = summarizeHttpLoadPhase(spec, raw);
    }
    const afterSample = sampler ? await sampler.snapshot() : null;

    const countsRead = collectCounts
      ? await page.evaluate(
          (names) => window.bench.readCounts(names),
          FASTIFY_COUNT_PHASES.map((p) => p.id),
        )
      : null;

    await previewPage.close().catch(() => {});
    sampler?.setPhase(null);
    await page.evaluate(() => window.bench.stopScript());
    await page.evaluate(() => window.bench.teardown());
    const memory = sampler ? await sampler.stop() : null;
    const loadAfter = harness.readLoadAvg();
    const built = collectTiming ? buildFastifyMetrics(started.readyMs, loadPhases, memory) : null;

    return {
      label,
      kind,
      ok: true,
      chromiumVersion,
      loadBefore,
      loadAfter,
      timingsMs: built ? built.timingsMs : null,
      metrics: built ? built.metrics : null,
      timingMeta: collectTiming
        ? {
            bootMountMs: round(boot.bootMountMs, 2),
            trialWallMs: round(performance.now() - tTrial, 2),
            clientCrossOriginIsolated: crossOriginIsolated,
            echoBodySampleBytes: JSON.stringify(echoTemplate).length,
            payloadBytes: FASTIFY_PAYLOAD_BYTES,
            loadPhases,
            pss_before_load_bytes: beforeSample ? beforeSample.totalPssBytes : null,
            pss_after_load_bytes: afterSample ? afterSample.totalPssBytes : null,
            renderer_pss_before_load_bytes: beforeSample
              ? beforeSample.byRole.renderer.pssBytes
              : null,
            renderer_pss_after_load_bytes: afterSample
              ? afterSample.byRole.renderer.pssBytes
              : null,
          }
        : null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason:
        collectTiming && !trackMemory
          ? '/proc/<pid>/smaps_rollup is unavailable on this host'
          : null,
      counts: countsRead ? countsRead.phases : null,
      countsMeta: countsRead ? { page1: countsRead.meta } : null,
    };
  } catch (err) {
    const memory = sampler ? await sampler.stop() : null;
    let tail = '';
    try {
      const st = await page.evaluate(() => window.bench?.getScriptState?.());
      if (st?.logs?.length) tail = `\nLast Fastify logs:\n${st.logs.slice(-15).join('\n')}`;
    } catch {}
    await page
      .evaluate(async () => {
        try {
          await window.bench?.stopScript?.();
        } catch {}
        try {
          await window.bench?.teardown?.();
        } catch {}
      })
      .catch(() => {});
    return {
      label,
      kind,
      ok: false,
      error: `${err instanceof Error ? err.message : String(err)}${tail}`,
      chromiumVersion,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: null,
      metrics: null,
      timingMeta: null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason: null,
      counts: null,
      countsMeta: null,
    };
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

async function startNodeFastify(harness, { oracleBin, siteDir, port, verbose, onSpawn }) {
  const tSpawn = performance.now();
  const child = spawn(oracleBin, ['./server.mjs', String(port)], {
    cwd: siteDir,
    env: cleanBaseNodeEnv(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (child.pid && onSpawn) onSpawn(child.pid);
  const logs = [];
  let ready = false;
  let exited = false;
  let resolveReady;
  let rejectReady;
  const readyPromise = new Promise((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });

  const onLine = (stream, raw) => {
    const clean = stripAnsi(raw);
    const offsetMs = performance.now() - tSpawn;
    if (logs.length >= 200) logs.shift();
    logs.push(`[${stream}] ${clean}`);
    if (verbose) console.log(`[node-fastify ${stream}] ${clean}`);
    if (!ready && isFastifyReadyLine(clean, port)) {
      ready = true;
      resolveReady(round(offsetMs, 2));
    }
  };

  harness.attachLineReader(child.stdout, (line) => onLine('stdout', line));
  harness.attachLineReader(child.stderr, (line) => onLine('stderr', line));

  const exitPromise = new Promise((resolve) => {
    child.once('exit', (code, signal) => {
      exited = true;
      if (!ready) {
        rejectReady(
          new Error(
            `Node Fastify exited before ready (code=${code}, signal=${signal}):\n${logs.slice(-20).join('\n')}`,
          ),
        );
      }
      resolve({ code, signal });
    });
  });

  const timer = setTimeout(() => {
    if (!ready) {
      rejectReady(
        new Error(`Node Fastify timed out waiting for ready:\n${logs.slice(-20).join('\n')}`),
      );
    }
  }, harness.READY_TIMEOUT_MS);

  const stop = async () => {
    if (exited) return;
    child.kill('SIGTERM');
    const done = await Promise.race([
      exitPromise.then(() => true),
      new Promise((r) => setTimeout(r, 5000, false)),
    ]);
    if (!done) {
      child.kill('SIGKILL');
      await exitPromise;
    }
  };

  try {
    const readyMs = await readyPromise;
    return { child, readyMs, logs, stop };
  } catch (err) {
    await stop();
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function runFastifyNodeTrial(
  harness,
  { label, oracleBin, siteDir, nodePort, memoryIntervalMs, verbose },
) {
  const loadBefore = harness.readLoadAvg();
  const trackMemory = harness.canSampleProcPss();
  const sampler = trackMemory ? harness.startPssSampler(null, memoryIntervalMs) : null;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const url = `http://127.0.0.1:${nodePort}/`;
  const echoTemplate = buildFastifyEchoBody(0);
  const tTrial = performance.now();
  let server = null;

  try {
    sampler?.setPhase('server_ready');
    server = await startNodeFastify(harness, {
      oracleBin,
      siteDir,
      port: nodePort,
      verbose,
      onSpawn: (pid) => sampler?.setRootPid(pid),
    });

    sampler?.setPhase('warmup');
    const { previewPage, crossOriginIsolated } = await openFastifyClientPage(
      context,
      url,
      harness.PAGE_TIMEOUT_MS,
      verbose,
    );
    await verifyFastifySchemaRejectsInvalid(previewPage);
    for (const wSpec of FASTIFY_WARMUP_SPECS) {
      await runBrowserLoadPhase(previewPage, wSpec, echoTemplate);
    }

    const beforeSample = sampler ? await sampler.snapshot() : null;
    const loadPhases = {};
    for (const spec of FASTIFY_LOAD_PHASES) {
      sampler?.setPhase(spec.id);
      const raw = await runBrowserLoadPhase(previewPage, spec, echoTemplate);
      loadPhases[spec.id] = summarizeHttpLoadPhase(spec, raw);
    }
    const afterSample = sampler ? await sampler.snapshot() : null;

    const readyMs = server.readyMs;
    await previewPage.close().catch(() => {});
    sampler?.setRootPid(null);
    await server.stop();
    server = null;
    const memory = sampler ? await sampler.stop() : null;
    const built = buildFastifyMetrics(readyMs, loadPhases, memory);

    return {
      label,
      ok: true,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: built.timingsMs,
      metrics: built.metrics,
      timingMeta: {
        trialWallMs: round(performance.now() - tTrial, 2),
        clientCrossOriginIsolated: crossOriginIsolated,
        echoBodySampleBytes: JSON.stringify(echoTemplate).length,
        payloadBytes: FASTIFY_PAYLOAD_BYTES,
        loadPhases,
        pss_before_load_bytes: beforeSample ? beforeSample.totalPssBytes : null,
        pss_after_load_bytes: afterSample ? afterSample.totalPssBytes : null,
        renderer_pss_before_load_bytes: null,
        renderer_pss_after_load_bytes: null,
      },
      memory,
    };
  } catch (err) {
    const memory = sampler ? await sampler.stop() : null;
    const tail = server?.logs?.length
      ? `\nLast Node Fastify logs:\n${server.logs.slice(-15).join('\n')}`
      : '';
    return {
      label,
      ok: false,
      error: `${err instanceof Error ? err.message : String(err)}${tail}`,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: null,
      metrics: null,
      timingMeta: null,
      memory,
    };
  } finally {
    if (server) await server.stop().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Scenario 2: Long Astro editing session (`edit-session`)
// ---------------------------------------------------------------------------

async function openTrackedAstroPreview(context, url, verbose, harness) {
  const previewPage = await context.newPage();
  const waiters = new Set();
  const tracker = {
    navSeq: 0,
    connected: false,
    lastConnectedNavSeq: -1,
    isConnected() {
      return tracker.connected && tracker.lastConnectedNavSeq === tracker.navSeq;
    },
    waitForConnected(timeoutMs, label) {
      if (tracker.isConnected()) return Promise.resolve();
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          waiters.delete(check);
          reject(
            new Error(
              `Timed out waiting for [vite] connected after ${label} ` +
                `(${timeoutMs} ms; navSeq=${tracker.navSeq}, lastConnectedNavSeq=${tracker.lastConnectedNavSeq})`,
            ),
          );
        }, timeoutMs);
        const check = () => {
          if (tracker.isConnected()) {
            clearTimeout(timer);
            waiters.delete(check);
            resolve();
          }
        };
        waiters.add(check);
      });
    },
  };

  previewPage.on('framenavigated', (frame) => {
    if (frame === previewPage.mainFrame()) {
      tracker.navSeq += 1;
      tracker.connected = false;
    }
  });
  previewPage.on('console', (msg) => {
    const text = msg.text();
    if (/\[vite\]\s*connecting/i.test(text)) {
      tracker.connected = false;
    } else if (/\[vite\]\s*connected/i.test(text)) {
      tracker.connected = true;
      tracker.lastConnectedNavSeq = tracker.navSeq;
      for (const check of [...waiters]) check();
    }
    if (verbose) console.log(`[preview ${msg.type()}] ${text}`);
  });
  previewPage.on('pageerror', (err) => {
    if (verbose) console.log(`[preview pageerror] ${err.stack ?? err.message}`);
  });

  const tNav = performance.now();
  const resp = await previewPage.goto(url, {
    waitUntil: 'domcontentloaded',
    timeout: harness.PAGE_TIMEOUT_MS,
  });
  const status = resp ? resp.status() : null;
  if (status !== 200) {
    await previewPage.close().catch(() => {});
    throw new Error(`Expected HTTP 200 from ${url}, got ${status}`);
  }
  await previewPage
    .locator('h1', { hasText: new RegExp(`^${INITIAL_HEADING}$`) })
    .waitFor({ state: 'visible', timeout: 30_000 });
  const pageMs = round(performance.now() - tNav, 2);

  await previewPage.waitForLoadState('load', { timeout: harness.SETTLE_TIMEOUT_MS });
  await tracker.waitForConnected(harness.VITE_CONNECT_TIMEOUT_MS, 'initial page load');
  return { previewPage, pageMs, tracker };
}

async function runEditLoop({
  previewPage,
  tracker,
  partition,
  writeIndex,
  onPhaseBegin,
  onPhaseEnd,
  onCheckpoint,
  harness,
}) {
  const periodicSet = new Set(partition.periodicCheckpointEdits);
  const edits = [];
  let currentPhase = null;

  for (let k = 1; k <= partition.totalEdits; k++) {
    const phase = editPhaseForIndex(k, partition);
    if (phase !== currentPhase) {
      if (currentPhase !== null) await onPhaseEnd();
      await onPhaseBegin(phase);
      currentPhase = phase;
    }

    const { heading, expectedTotal, source } = buildEditIndexAstro(k);
    const prevNavSeq = tracker.navSeq;
    const tEdit = performance.now();
    await writeIndex(source);
    await previewPage
      .locator('h1', { hasText: new RegExp(`^${heading}$`) })
      .waitFor({ state: 'visible', timeout: harness.EDIT_TIMEOUT_MS });
    const editMs = round(performance.now() - tEdit, 2);

    const totalAttr = await previewPage
      .locator(`p[data-edit="${k}"]`)
      .getAttribute('data-total', { timeout: 5000 });
    if (totalAttr !== String(expectedTotal)) {
      throw new Error(
        `Edit ${k} frontmatter mismatch: expected data-total=${expectedTotal}, got ${String(totalAttr)}`,
      );
    }

    await previewPage.waitForLoadState('load', { timeout: harness.SETTLE_TIMEOUT_MS });
    await tracker.waitForConnected(harness.VITE_CONNECT_TIMEOUT_MS, `edit ${k}`);
    const readyForNextMs = round(performance.now() - tEdit, 2);
    const reloadCount = tracker.navSeq - prevNavSeq;

    edits.push({
      editIndex: k,
      phase,
      editMs,
      readyForNextMs,
      reloaded: reloadCount > 0,
      reloadCount,
    });

    if (k === partition.warmupEnd) {
      await onPhaseEnd();
      currentPhase = null;
      await onCheckpoint('after_warmup', k, true);
    } else if (k === partition.totalEdits) {
      await onPhaseEnd();
      currentPhase = null;
      await onCheckpoint('after_edits', k, true);
    } else if (periodicSet.has(k)) {
      await onCheckpoint(`after_edit_${k}`, k, true);
    }
  }

  if (currentPhase !== null) {
    await onPhaseEnd();
  }
  return edits;
}

async function collectPostGcSnapshot(
  context,
  pages,
  sampler,
  editIndex,
  tTrial,
  { hostRendererPid = null } = {},
) {
  let targetsCollected = 0;
  try {
    await withTimeout(
      (async () => {
        for (const targetPage of pages) {
          const cdp = await context.newCDPSession(targetPage);
          try {
            await cdp.send('HeapProfiler.collectGarbage');
            targetsCollected += 1;
          } finally {
            await cdp.detach().catch(() => {});
          }
        }
      })(),
      POST_GC_TIMEOUT_MS,
      'CDP HeapProfiler.collectGarbage',
    );
    await sleep(POST_GC_SETTLE_MS);
    const sample = await sampler.snapshot({ record: false });
    return {
      ok: sample !== null,
      scope: POST_GC_SCOPE,
      targetsCollected,
      checkpoint: sample
        ? toPssCheckpoint(sample, {
            label: 'post_gc',
            editIndex,
            includeInSlope: false,
            includeRenderer: true,
            elapsedMs: performance.now() - tTrial,
          })
        : null,
      ...(hostRendererPid !== null
        ? { hostRendererPssBytes: sample ? lookupRendererPss(sample, hostRendererPid) : null }
        : {}),
      error: sample === null ? 'PSS snapshot returned null' : null,
    };
  } catch (err) {
    return {
      ok: false,
      scope: POST_GC_SCOPE,
      targetsCollected,
      checkpoint: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

function buildEditSessionMetrics(
  serverReadyMs,
  firstPageMs,
  latencySummary,
  memorySummary,
  memory,
) {
  const metrics = {
    server_ready: round(serverReadyMs, 2),
    first_page: firstPageMs,
    edit_p50_ms: latencySummary.editP50Ms,
    edit_p95_ms: latencySummary.editP95Ms,
    edit_p99_ms: latencySummary.editP99Ms,
    edit_early_median_ms: latencySummary.editEarlyMedianMs,
    edit_late_median_ms: latencySummary.editLateMedianMs,
    edit_drift_ms: latencySummary.editDriftMs,
    edit_total_ms: latencySummary.editTotalMs,
    peak_pss_bytes: memory ? memory.peakPssBytes : null,
    pss_after_warmup_bytes: memorySummary.pssAfterWarmupBytes,
    pss_after_edits_bytes: memorySummary.pssAfterEditsBytes,
    pss_settled_bytes: memorySummary.pssSettledBytes,
    pss_growth_bytes: memorySummary.pssGrowthBytes,
    pss_slope_bytes_per_edit: memorySummary.pssSlopeBytesPerEdit,
  };
  const timingsMs = {
    server_ready: metrics.server_ready,
    first_page: metrics.first_page,
    edit_p50_ms: metrics.edit_p50_ms,
    edit_p95_ms: metrics.edit_p95_ms,
    edit_p99_ms: metrics.edit_p99_ms,
    edit_early_median_ms: metrics.edit_early_median_ms,
    edit_late_median_ms: metrics.edit_late_median_ms,
    edit_drift_ms: metrics.edit_drift_ms,
    edit_total_ms: metrics.edit_total_ms,
  };
  return { metrics, timingsMs };
}

export async function runEditSessionTabTrial(
  harness,
  { label, distDir, servers, port, kind, memoryIntervalMs, verbose, partition },
) {
  const collectCounts = kind === 'counts';
  const collectTiming = kind === 'timing';
  if (collectCounts) harness.assertInstrumentedDist(distDir);
  if (collectTiming) harness.assertProductionDist(distDir, label);

  servers.setDistDir(distDir);
  const loadBefore = harness.readLoadAvg();
  const trackMemory = collectTiming && harness.canSampleProcPss();
  const { browser, rootPid } = await harness.launchChromiumWithPid(trackMemory);
  const chromiumVersion = browser.version();
  const sampler = trackMemory ? harness.startPssSampler(rootPid, memoryIntervalMs) : null;
  const context = await browser.newContext();
  const page = await context.newPage();
  if (verbose) {
    page.on('console', (msg) => console.log(`[host ${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => console.log(`[host pageerror] ${err.stack ?? err.message}`));
  }

  const hostUrl = `http://localhost:${port}/`;
  const wasmUrl = servers.hasEsbuildWasm ? `http://localhost:${port}/esbuild.wasm` : null;
  const args = astroDevArgs(harness.ASTRO_GUEST_PORT);
  const env = { ASTRO_TELEMETRY_DISABLED: '1', ...DIAGNOSTIC_ENV };
  const tTrial = performance.now();
  const checkpoints = [];
  let memory = null;

  const recordCheckpoint = async (cpLabel, editIndex, includeInSlope) => {
    if (!sampler) return;
    const sample = await sampler.snapshot();
    if (!sample) return;
    checkpoints.push(
      toPssCheckpoint(sample, {
        label: cpLabel,
        editIndex,
        includeInSlope,
        includeRenderer: true,
        elapsedMs: performance.now() - tTrial,
      }),
    );
  };

  try {
    sampler?.setPhase('boot_mount');
    await page.goto(hostUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => Boolean(window.bench), { timeout: 30_000 });
    const boot = await page.evaluate((u) => window.bench.bootAndMount(u), wasmUrl);
    if (boot.hasCounters !== collectCounts) {
      throw new Error(
        `Runtime counter mismatch for ${label}: expected hasCounters=${collectCounts}, got ${boot.hasCounters}`,
      );
    }
    await page.evaluate(() => window.bench.clearAppCaches());

    sampler?.setPhase('server_ready');
    const started = await page.evaluate((cfg) => window.bench.startAstro(cfg), {
      port: harness.ASTRO_GUEST_PORT,
      args,
      env,
      trackDep: false,
      readyPhase: 'server_ready',
      nextPhase: 'first_page',
      timeoutMs: harness.READY_TIMEOUT_MS,
      verbose,
    });

    sampler?.setPhase('first_page');
    const previewUrl = await page.evaluate(
      (p) => window.bench.preview(p),
      harness.ASTRO_GUEST_PORT,
    );
    const { previewPage, pageMs, tracker } = await openTrackedAstroPreview(
      context,
      previewUrl,
      verbose,
      harness,
    );
    await page.evaluate(
      (ms) => window.bench.waitForDepBundlingSettle(ms),
      harness.SETTLE_TIMEOUT_MS,
    );
    await page.evaluate(() => window.bench.endPhase());
    await recordCheckpoint('after_first_page', 0, false);

    const edits = await runEditLoop({
      previewPage,
      tracker,
      partition,
      writeIndex: (source) => page.evaluate((text) => window.bench.writeIndex(text), source),
      onPhaseBegin: async (phase) => {
        sampler?.setPhase(phase);
        await page.evaluate((p) => window.bench.beginPhase(p), phase);
      },
      onPhaseEnd: () => page.evaluate(() => window.bench.endPhase()),
      onCheckpoint: recordCheckpoint,
      harness,
    });

    let postGc = null;
    if (collectTiming) {
      sampler?.setPhase('settle');
      await sleep(EDIT_SESSION_SETTLE_MS);
      await recordCheckpoint('settled', partition.totalEdits, false);
      // Stop periodic sampling before CDP GC so post-GC never affects peak_pss_bytes or settled PSS.
      memory = sampler ? await sampler.stop() : null;
      if (sampler) {
        postGc = await collectPostGcSnapshot(
          context,
          [page, previewPage],
          sampler,
          partition.totalEdits,
          tTrial,
        );
      }
    }

    const astroState = await page.evaluate(() => window.bench.getAstroState());
    const dep = harness.summarizeDepEvents(astroState.depEvents);
    const countPhaseNames = buildEditSessionCountPhases(partition).map((p) => p.id);
    const countsRead = collectCounts
      ? await page.evaluate((names) => window.bench.readCounts(names), countPhaseNames)
      : null;

    await previewPage.close().catch(() => {});
    await page.evaluate(() => window.bench.stopAstro());
    await page.evaluate(() => window.bench.teardown());
    const loadAfter = harness.readLoadAvg();

    const latencySummary = collectTiming ? summarizeEditSessionLatencies(edits, partition) : null;
    const memorySummary = collectTiming ? summarizeEditMemoryCurve(checkpoints) : null;
    const built = collectTiming
      ? buildEditSessionMetrics(started.readyMs, pageMs, latencySummary, memorySummary, memory)
      : null;

    return {
      label,
      kind,
      ok: true,
      chromiumVersion,
      loadBefore,
      loadAfter,
      timingsMs: built ? built.timingsMs : null,
      metrics: built ? built.metrics : null,
      timingMeta: collectTiming
        ? {
            bootMountMs: round(boot.bootMountMs, 2),
            trialWallMs: round(performance.now() - tTrial, 2),
            settleMs: EDIT_SESSION_SETTLE_MS,
            partition,
            firstStartDepBundling: dep,
            latencySummary,
            edits,
            memoryCurve: checkpoints,
            memorySummary,
            postGc,
          }
        : null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason:
        collectTiming && !trackMemory
          ? '/proc/<pid>/smaps_rollup is unavailable on this host'
          : null,
      counts: countsRead ? countsRead.phases : null,
      countsMeta: countsRead
        ? {
            page1: countsRead.meta,
            partition,
            depBundlingDetected: dep.detected,
            depBundlingRuns: dep.bundleRuns,
            reloadedEdits: edits.filter((e) => e.reloaded).length,
            multiReloadEdits: edits.filter((e) => e.reloadCount > 1).length,
          }
        : null,
    };
  } catch (err) {
    if (!memory && sampler) memory = await sampler.stop();
    let tail = '';
    try {
      const st = await page.evaluate(() => window.bench?.getAstroState?.());
      if (st?.logs?.length) tail = `\nLast Astro logs:\n${st.logs.slice(-15).join('\n')}`;
    } catch {}
    await page
      .evaluate(async () => {
        try {
          await window.bench?.stopAstro?.();
        } catch {}
        try {
          await window.bench?.teardown?.();
        } catch {}
      })
      .catch(() => {});
    return {
      label,
      kind,
      ok: false,
      error: `${err instanceof Error ? err.message : String(err)}${tail}`,
      chromiumVersion,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: null,
      metrics: null,
      timingMeta: null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason: null,
      counts: null,
      countsMeta: null,
    };
  } finally {
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

export async function runEditSessionNodeTrial(
  harness,
  { label, oracleBin, siteDir, nodePort, memoryIntervalMs, verbose, partition },
) {
  const loadBefore = harness.readLoadAvg();
  const trackMemory = harness.canSampleProcPss();
  const sampler = trackMemory ? harness.startPssSampler(null, memoryIntervalMs) : null;
  const browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const url = `http://127.0.0.1:${nodePort}/`;
  const indexPath = path.join(siteDir, 'src/pages/index.astro');
  const tTrial = performance.now();
  const checkpoints = [];
  let server = null;
  let memory = null;

  const recordCheckpoint = async (cpLabel, editIndex, includeInSlope) => {
    if (!sampler) return;
    const sample = await sampler.snapshot();
    if (!sample) return;
    checkpoints.push(
      toPssCheckpoint(sample, {
        label: cpLabel,
        editIndex,
        includeInSlope,
        includeRenderer: false,
        elapsedMs: performance.now() - tTrial,
      }),
    );
  };

  try {
    await harness.syncAstroFixtureSources(siteDir);
    await harness.clearHostAppCaches(siteDir);
    sampler?.setPhase('server_ready');
    server = await harness.startNodeAstro({
      oracleBin,
      siteDir,
      port: nodePort,
      verbose,
      onSpawn: (pid) => sampler?.setRootPid(pid),
    });
    const readyMs = server.readyMs;

    sampler?.setPhase('first_page');
    const { previewPage, pageMs, tracker } = await openTrackedAstroPreview(
      context,
      url,
      verbose,
      harness,
    );
    await server.waitForDepSettle(harness.SETTLE_TIMEOUT_MS);
    await recordCheckpoint('after_first_page', 0, false);

    const edits = await runEditLoop({
      previewPage,
      tracker,
      partition,
      writeIndex: (source) => writeFile(indexPath, source, 'utf8'),
      onPhaseBegin: async (phase) => {
        sampler?.setPhase(phase);
      },
      onPhaseEnd: async () => {},
      onCheckpoint: recordCheckpoint,
      harness,
    });

    sampler?.setPhase('settle');
    await sleep(EDIT_SESSION_SETTLE_MS);
    await recordCheckpoint('settled', partition.totalEdits, false);
    memory = sampler ? await sampler.stop() : null;

    const dep = harness.summarizeDepEvents(server.depEvents);
    await previewPage.close().catch(() => {});
    sampler?.setRootPid(null);
    await server.stop();
    server = null;

    const latencySummary = summarizeEditSessionLatencies(edits, partition);
    const memorySummary = summarizeEditMemoryCurve(checkpoints);
    const built = buildEditSessionMetrics(readyMs, pageMs, latencySummary, memorySummary, memory);

    return {
      label,
      ok: true,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: built.timingsMs,
      metrics: built.metrics,
      timingMeta: {
        trialWallMs: round(performance.now() - tTrial, 2),
        settleMs: EDIT_SESSION_SETTLE_MS,
        partition,
        firstStartDepBundling: dep,
        latencySummary,
        edits,
        memoryCurve: checkpoints,
        memorySummary,
        postGc: null,
      },
      memory,
    };
  } catch (err) {
    if (!memory && sampler) memory = await sampler.stop();
    const tail = server?.logs?.length
      ? `\nLast Node Astro logs:\n${server.logs.slice(-15).join('\n')}`
      : '';
    return {
      label,
      ok: false,
      error: `${err instanceof Error ? err.message : String(err)}${tail}`,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: null,
      metrics: null,
      timingMeta: null,
      memory,
    };
  } finally {
    if (server) await server.stop().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
    try {
      await harness.syncAstroFixtureSources(siteDir);
    } catch (restoreErr) {
      console.error(
        `WARNING: failed to restore ${indexPath}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
      );
    }
    await harness.clearHostAppCaches(siteDir).catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Scenario 3: Sequential BrowserContainer churn (`container-churn`)
// ---------------------------------------------------------------------------

function lookupRendererPss(sample, pid) {
  if (pid === null || !sample?.rendererEntries) return null;
  const match = sample.rendererEntries.find((entry) => entry.pid === pid);
  return match ? match.pssBytes : null;
}

function toChurnPssCheckpoint(
  sample,
  { label, roundIndex, isRoundCheckpoint, elapsedMs, hostRendererPid = null },
) {
  return {
    label,
    roundIndex,
    isRoundCheckpoint,
    totalPssBytes: sample.totalPssBytes,
    rendererPssBytes: sample.byRole.renderer.pssBytes,
    rendererProcesses: sample.byRole.renderer.processes,
    hostRendererPssBytes: lookupRendererPss(sample, hostRendererPid),
    swapPssBytes: sample.totalSwapPssBytes,
    rssBytes: sample.totalRssBytes,
    processCount: sample.processCount,
    elapsedMs: round(elapsedMs, 1),
  };
}

function countPlaywrightPreviewSws(context) {
  let count = 0;
  for (const sw of context.serviceWorkers()) {
    if (sw.url().includes(PREVIEW_SW_SCRIPT_NAME)) count += 1;
  }
  return count;
}

async function createPreviewSwTracker(context, page) {
  let cdp = null;
  try {
    cdp = await context.newCDPSession(page);
    const regMap = new Map();
    const verMap = new Map();
    cdp.on('ServiceWorker.workerRegistrationUpdated', (ev) => {
      for (const reg of ev.registrations ?? []) regMap.set(reg.registrationId, reg);
    });
    cdp.on('ServiceWorker.workerVersionUpdated', (ev) => {
      for (const ver of ev.versions ?? []) verMap.set(ver.versionId, ver);
    });
    await cdp.send('ServiceWorker.enable');
    const classify = () => classifyPreviewServiceWorkers(regMap.values(), verMap.values());
    return {
      classify,
      async stopRedundant({ sampler, baselineRendererCount }) {
        // Wait briefly for a just-unregistered preview SW to transition to
        // isDeleted + redundant + 0 controlled clients before classifying.
        const tWait = performance.now();
        let before = classify();
        while (
          before.activeCount > 0 &&
          performance.now() - tWait < CONTAINER_CHURN_SW_DRAIN_TIMEOUT_MS
        ) {
          await sleep(CONTAINER_CHURN_WORKER_DRAIN_POLL_MS);
          before = classify();
        }
        const waitMs = round(performance.now() - tWait, 1);
        const targets = before.redundantRunningVersionIds;
        if (targets.length === 0) {
          return { before, after: before, stoppedCount: 0, waitMs, stopMs: 0 };
        }
        const tStop = performance.now();
        let stoppedCount = 0;
        for (const versionId of targets) {
          try {
            await cdp.send('ServiceWorker.stopWorker', { versionId });
            stoppedCount += 1;
          } catch {
            if (verMap.get(versionId)?.runningStatus === 'stopped') stoppedCount += 1;
          }
        }
        const targetSet = new Set(targets);
        let after = classify();
        while (performance.now() - tStop < CONTAINER_CHURN_SW_DRAIN_TIMEOUT_MS) {
          const stillRunning = after.redundantRunningVersionIds.some((id) => targetSet.has(id));
          const pwPreview = countPlaywrightPreviewSws(context);
          if (!stillRunning && pwPreview <= after.activeCount) {
            if (sampler && baselineRendererCount !== null && after.activeCount === 0) {
              const snap = await sampler.snapshot({ record: false });
              if (!snap || snap.byRole.renderer.processes <= baselineRendererCount) break;
            } else {
              break;
            }
          }
          await sleep(CONTAINER_CHURN_WORKER_DRAIN_POLL_MS);
          after = classify();
        }
        return {
          before,
          after,
          stoppedCount,
          waitMs,
          stopMs: round(performance.now() - tStop, 1),
        };
      },
      async detach() {
        await cdp.detach().catch(() => {});
      },
    };
  } catch {
    if (cdp) await cdp.detach().catch(() => {});
    return null;
  }
}

async function readCdpTargetCounts(browserCdp) {
  if (!browserCdp) return null;
  try {
    const { targetInfos } = await browserCdp.send('Target.getTargets');
    let workers = 0;
    let sharedWorkers = 0;
    let serviceWorkers = 0;
    let iframes = 0;
    let pages = 0;
    for (const info of targetInfos ?? []) {
      if (info.type === 'worker') workers += 1;
      else if (info.type === 'shared_worker') sharedWorkers += 1;
      else if (info.type === 'service_worker') serviceWorkers += 1;
      else if (info.type === 'iframe') iframes += 1;
      else if (info.type === 'page') pages += 1;
    }
    return { workers, sharedWorkers, serviceWorkers, iframes, pages };
  } catch {
    return null;
  }
}

async function snapshotChurnWorkers(page, context, browserCdp, extra = {}) {
  const sws = context.serviceWorkers();
  let previewServiceWorkers = 0;
  let rootServiceWorkers = 0;
  for (const sw of sws) {
    if (sw.url().includes(PREVIEW_SW_SCRIPT_NAME)) previewServiceWorkers += 1;
    else rootServiceWorkers += 1;
  }
  const dom = await page.evaluate(() => window.bench.readHostDomState());
  const cdpTargets = await readCdpTargetCounts(browserCdp);
  return {
    pageWorkers: page.workers().length,
    ...extra,
    serviceWorkers: sws.length,
    rootServiceWorkers,
    previewServiceWorkers,
    hostIframes: dom.hostIframes,
    bridgeIframes: dom.bridgeIframes,
    previewIframes: dom.previewIframes,
    hostSwRegistrations: dom.hostSwRegistrations,
    cdpTargets,
  };
}

async function serveFastifyPreviewIframe(page, previewUrl, roundIndex, pageTimeoutMs) {
  const frameName = `bench-preview-${roundIndex}`;
  const reqId = `churn-r${roundIndex}`;
  await page.evaluate(({ url, name }) => window.bench.mountPreviewFrame(url, name), {
    url: previewUrl,
    name: frameName,
  });
  const frameLoc = page.frameLocator(`iframe[name="${frameName}"]`);
  await frameLoc
    .locator('h1', { hasText: new RegExp(`^${FASTIFY_READY_HEADING}$`) })
    .waitFor({ state: 'visible', timeout: pageTimeoutMs });
  const frame = page.frame({ name: frameName });
  if (!frame) {
    throw new Error(`Round ${roundIndex}: preview iframe "${frameName}" not found after load`);
  }
  await withTimeout(
    frame.evaluate(async (expectedReqId) => {
      const res = await fetch('/json', {
        method: 'GET',
        cache: 'no-store',
        headers: { 'x-bench-req-id': expectedReqId },
      });
      const text = await res.text();
      if (res.status !== 200) {
        throw new Error(`${expectedReqId}: GET /json status ${res.status} (expected 200)`);
      }
      const hdr = res.headers.get('x-bench-req-id');
      if (hdr !== expectedReqId) {
        throw new Error(`${expectedReqId}: GET /json header x-bench-req-id=${String(hdr)}`);
      }
      const data = JSON.parse(text);
      if (
        !data ||
        data.ok !== true ||
        data.reqId !== expectedReqId ||
        data.route !== 'json' ||
        data.service !== 'fastify-http' ||
        !Array.isArray(data.items) ||
        data.items.length !== 4
      ) {
        throw new Error(`${expectedReqId}: GET /json unexpected body: ${text.slice(0, 160)}`);
      }
    }, reqId),
    30_000,
    `container-churn round ${roundIndex} GET /json`,
  );
}

function buildContainerChurnMetrics(
  latencySummary,
  memorySummary,
  memory,
  settledWorkers,
  stoppedRedundantPreviewSws,
) {
  const swState = settledWorkers?.previewSwState ?? null;
  const metrics = {
    round_1_ms: latencySummary.round1Ms,
    round_p50_ms: latencySummary.roundP50Ms,
    round_p95_ms: latencySummary.roundP95Ms,
    round_drift_ms: latencySummary.roundDriftMs,
    round_total_ms: latencySummary.roundTotalMs,
    teardown_p50_ms: latencySummary.teardownP50Ms,
    peak_pss_bytes: memory ? memory.peakPssBytes : null,
    pss_baseline_bytes: memorySummary.pssBaselineBytes,
    pss_after_round_1_bytes: memorySummary.pssAfterRound1Bytes,
    pss_after_round_n_bytes: memorySummary.pssAfterRoundNBytes,
    pss_settled_bytes: memorySummary.pssSettledBytes,
    pss_round_growth_bytes: memorySummary.pssRoundGrowthBytes,
    pss_growth_bytes: memorySummary.pssGrowthBytes,
    pss_slope_bytes_per_round: memorySummary.pssSlopeBytesPerRound,
    pss_slope_full_bytes_per_round: memorySummary.pssSlopeFullBytesPerRound,
    pss_post_gc_bytes: memorySummary.pssPostGcBytes,
    pss_post_gc_growth_bytes: memorySummary.pssPostGcGrowthBytes,
    host_renderer_pss_after_round_1_bytes: memorySummary.hostRendererAfterRound1Bytes,
    host_renderer_pss_settled_bytes: memorySummary.hostRendererSettledBytes,
    host_renderer_pss_growth_bytes: memorySummary.hostRendererGrowthBytes,
    host_renderer_pss_post_gc_growth_bytes: memorySummary.hostRendererPostGcGrowthBytes,
    host_renderer_pss_slope_bytes_per_round: memorySummary.hostRendererSlopeBytesPerRound,
    retained_page_workers: settledWorkers ? settledWorkers.pageWorkers : null,
    retained_preview_sws: settledWorkers ? settledWorkers.previewServiceWorkers : null,
    retained_active_preview_sws: swState ? swState.activeCount : null,
    retained_redundant_preview_sws: swState ? swState.redundantRunningVersionIds.length : null,
    stopped_redundant_preview_sws: stoppedRedundantPreviewSws,
    retained_host_iframes: settledWorkers ? settledWorkers.hostIframes : null,
  };
  const timingsMs = {
    round_1_ms: metrics.round_1_ms,
    round_p50_ms: metrics.round_p50_ms,
    round_p95_ms: metrics.round_p95_ms,
    round_drift_ms: metrics.round_drift_ms,
    round_total_ms: metrics.round_total_ms,
    teardown_p50_ms: metrics.teardown_p50_ms,
  };
  return { metrics, timingsMs };
}

export async function runContainerChurnTabTrial(
  harness,
  { label, distDir, servers, port, kind, memoryIntervalMs, verbose, partition },
) {
  const collectCounts = kind === 'counts';
  const collectTiming = kind === 'timing';
  if (collectCounts) harness.assertInstrumentedDist(distDir);
  if (collectTiming) harness.assertProductionDist(distDir, label);

  servers.setDistDir(distDir);
  const loadBefore = harness.readLoadAvg();
  const trackMemory = collectTiming && harness.canSampleProcPss();
  const { browser, rootPid } = await harness.launchChromiumWithPid(trackMemory);
  const chromiumVersion = browser.version();
  const sampler = trackMemory ? harness.startPssSampler(rootPid, memoryIntervalMs) : null;
  const context = await browser.newContext();
  const page = await context.newPage();
  let browserCdp = null;
  try {
    browserCdp = await browser.newBrowserCDPSession();
  } catch {
    browserCdp = null;
  }
  const swTracker = collectTiming ? await createPreviewSwTracker(context, page) : null;
  if (verbose) {
    page.on('console', (msg) => console.log(`[host ${msg.type()}] ${msg.text()}`));
    page.on('pageerror', (err) => console.log(`[host pageerror] ${err.stack ?? err.message}`));
  }

  const hostUrl = `http://localhost:${port}/`;
  const wasmUrl = servers.hasEsbuildWasm ? `http://localhost:${port}/esbuild.wasm` : null;
  const readyLine = `LISTENING http://127.0.0.1:${FASTIFY_GUEST_PORT}`;
  const tTrial = performance.now();
  const checkpoints = [];
  const roundTimings = [];
  const roundLifecycle = [];
  let memory = null;
  let activeRound = 0;
  let hostRendererPid = null;
  let baselineRendererCount = null;
  let totalStoppedRedundantPreviewSws = 0;

  const recordCheckpoint = async (
    cpLabel,
    roundIndex,
    isRoundCheckpoint,
    { captureHost = false } = {},
  ) => {
    if (!sampler) return null;
    const sample = await sampler.snapshot();
    if (!sample) return null;
    if (captureHost) {
      hostRendererPid = selectHostRendererPid(sample.rendererEntries);
      baselineRendererCount = sample.byRole.renderer.processes;
    }
    const cp = toChurnPssCheckpoint(sample, {
      label: cpLabel,
      roundIndex,
      isRoundCheckpoint,
      elapsedMs: performance.now() - tTrial,
      hostRendererPid,
    });
    checkpoints.push(cp);
    return cp;
  };

  try {
    sampler?.setPhase('baseline');
    await page.goto(hostUrl, { waitUntil: 'domcontentloaded', timeout: 30_000 });
    await page.waitForFunction(() => Boolean(window.bench), { timeout: 30_000 });
    const pageToken = await page.evaluate(() => {
      const token = crypto.randomUUID();
      window.__benchPageToken = token;
      return token;
    });
    const baselineWorkers = await snapshotChurnWorkers(page, context, browserCdp, {
      ...(swTracker ? { previewSwState: swTracker.classify() } : {}),
    });
    await recordCheckpoint('baseline', 0, false, { captureHost: true });

    let currentPhase = null;
    for (let k = 1; k <= partition.totalRounds; k++) {
      activeRound = k;
      const phase = churnPhaseForRound(k, partition);
      if (phase !== currentPhase) {
        if (currentPhase !== null) await page.evaluate(() => window.bench.endPhase());
        await page.evaluate((p) => window.bench.beginPhase(p), phase);
        currentPhase = phase;
      }
      sampler?.setPhase(`round_${k}`);

      const boot = await page.evaluate(
        (u) => window.bench.bootAndMount(u, { mountAstroHelpers: false, cacheBundle: true }),
        wasmUrl,
      );
      if (boot.hasCounters !== collectCounts) {
        throw new Error(
          `Runtime counter mismatch for ${label} round ${k}: expected hasCounters=${collectCounts}, got ${boot.hasCounters}`,
        );
      }

      const started = await page.evaluate((cfg) => window.bench.startScript(cfg), {
        scriptPath: '/app/server.mjs',
        args: [String(FASTIFY_GUEST_PORT)],
        env: {},
        readyLine,
        readyPhase: null,
        timeoutMs: harness.READY_TIMEOUT_MS,
        verbose,
      });

      const tReq = performance.now();
      const previewUrl = await page.evaluate((p) => window.bench.preview(p), FASTIFY_GUEST_PORT);
      await serveFastifyPreviewIframe(page, previewUrl, k, harness.PAGE_TIMEOUT_MS);
      const requestMs = performance.now() - tReq;

      // Observe live workers and kernel resources before removing the preview
      // iframe and tearing down the container (outside round latency timers).
      const workersBefore = await snapshotChurnWorkers(page, context, browserCdp);
      const resourcesBefore = await page.evaluate(() => window.bench.readResources());

      await page.evaluate(() => window.bench.removePreviewFrame());
      const td = await page.evaluate(() =>
        window.bench.teardown({ preservePhase: true, readResourcesAfter: true }),
      );

      // Wait briefly for async CDP worker-close events so terminated workers
      // are not misreported as leaked, while keeping a strict 1s ceiling.
      const pageWorkersImmediate = page.workers().length;
      const tDrain = performance.now();
      while (
        page.workers().length > 0 &&
        performance.now() - tDrain < CONTAINER_CHURN_WORKER_DRAIN_TIMEOUT_MS
      ) {
        await sleep(CONTAINER_CHURN_WORKER_DRAIN_POLL_MS);
      }
      const workerDrainMs = round(performance.now() - tDrain, 1);
      let swCleanup = null;
      if (swTracker) {
        swCleanup = await swTracker.stopRedundant({ sampler, baselineRendererCount });
        totalStoppedRedundantPreviewSws += swCleanup.stoppedCount;
      }
      const workersAfter = await snapshotChurnWorkers(page, context, browserCdp, {
        pageWorkersImmediate,
        workerDrainMs,
        ...(swCleanup
          ? {
              previewSwStateBeforeStop: swCleanup.before,
              previewSwState: swCleanup.after,
              stoppedRedundantPreviewSws: swCleanup.stoppedCount,
              previewSwWaitMs: swCleanup.waitMs,
              previewSwStopMs: swCleanup.stopMs,
            }
          : {}),
      });

      const observedToken = await page.evaluate(() => window.__benchPageToken);
      if (observedToken !== pageToken) {
        throw new Error(`Host page unexpectedly reloaded during round ${k}`);
      }

      const cp = await recordCheckpoint(`after_round_${k}`, k, true);
      const bootMountMs = round(boot.bootMountMs, 2);
      const serverReadyMs = round(started.readyMs, 2);
      const reqMs = round(requestMs, 2);
      const teardownMs = round(td.teardownMs, 2);
      const roundMs = round(boot.bootMountMs + started.readyMs + requestMs + td.teardownMs, 2);
      roundTimings.push({
        roundIndex: k,
        phase,
        bootMountMs,
        serverReadyMs,
        requestMs: reqMs,
        teardownMs,
        roundMs,
      });
      roundLifecycle.push({
        roundIndex: k,
        phase,
        workersBefore,
        workersAfter,
        resourcesBefore,
        resourcesAfter: td.resourcesAfter,
        ...(collectTiming
          ? {
              bootMountMs,
              serverReadyMs,
              requestMs: reqMs,
              teardownMs,
              roundMs,
              pssAfterBytes: cp ? cp.totalPssBytes : null,
              rendererPssAfterBytes: cp ? cp.rendererPssBytes : null,
              hostRendererPssAfterBytes: cp ? cp.hostRendererPssBytes : null,
            }
          : {}),
      });
    }

    if (currentPhase !== null) {
      await page.evaluate(() => window.bench.endPhase());
    }

    let settledWorkers = null;
    let postGc = null;
    let postGcCheckpoint = null;
    let postGcWorkers = null;
    if (collectTiming) {
      sampler?.setPhase('settle');
      await sleep(CONTAINER_CHURN_SETTLE_MS);
      await recordCheckpoint('settled', partition.totalRounds, false);
      settledWorkers = await snapshotChurnWorkers(page, context, browserCdp, {
        ...(swTracker ? { previewSwState: swTracker.classify() } : {}),
      });
      // Stop periodic sampling before CDP GC so post-GC never affects peak_pss_bytes or settled PSS.
      memory = sampler ? await sampler.stop() : null;
      if (sampler) {
        const rawPostGc = await collectPostGcSnapshot(
          context,
          [page],
          sampler,
          partition.totalRounds,
          tTrial,
          { hostRendererPid },
        );
        const { hostRendererPssBytes: postGcHostPss = null, ...postGcRest } = rawPostGc;
        if (rawPostGc.checkpoint) {
          const c = rawPostGc.checkpoint;
          postGcCheckpoint = {
            label: 'post_gc',
            roundIndex: partition.totalRounds,
            isRoundCheckpoint: false,
            totalPssBytes: c.totalPssBytes,
            rendererPssBytes: c.rendererPssBytes,
            rendererProcesses: c.rendererProcesses,
            hostRendererPssBytes: postGcHostPss,
            swapPssBytes: c.swapPssBytes,
            rssBytes: c.rssBytes,
            processCount: c.processCount,
            elapsedMs: c.elapsedMs,
          };
        }
        postGc = { ...postGcRest, checkpoint: postGcCheckpoint };
        postGcWorkers = await snapshotChurnWorkers(page, context, browserCdp, {
          ...(swTracker ? { previewSwState: swTracker.classify() } : {}),
        });
      }
    }

    const countPhaseNames = buildContainerChurnCountPhases(partition).map((p) => p.id);
    const countsRead = collectCounts
      ? await page.evaluate((names) => window.bench.readCounts(names), countPhaseNames)
      : null;

    const loadAfter = harness.readLoadAvg();
    const latencySummary = collectTiming
      ? summarizeContainerChurnLatencies(roundTimings, partition)
      : null;
    const memorySummary = collectTiming
      ? summarizeContainerChurnMemoryCurve(checkpoints, partition.totalRounds, postGcCheckpoint)
      : null;
    const stoppedRedundantPreviewSws = swTracker ? totalStoppedRedundantPreviewSws : null;
    const built = collectTiming
      ? buildContainerChurnMetrics(
          latencySummary,
          memorySummary,
          memory,
          settledWorkers,
          stoppedRedundantPreviewSws,
        )
      : null;

    return {
      label,
      kind,
      ok: true,
      chromiumVersion,
      loadBefore,
      loadAfter,
      timingsMs: built ? built.timingsMs : null,
      metrics: built ? built.metrics : null,
      timingMeta: collectTiming
        ? {
            trialWallMs: round(performance.now() - tTrial, 2),
            settleMs: CONTAINER_CHURN_SETTLE_MS,
            singleHostPageVerified: true,
            hostRendererPid,
            baselineRendererCount,
            stoppedRedundantPreviewSws,
            partition,
            baselineWorkers,
            settledWorkers,
            postGcWorkers,
            latencySummary,
            rounds: roundLifecycle,
            memoryCurve: checkpoints,
            memorySummary,
            postGc,
          }
        : null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason:
        collectTiming && !trackMemory
          ? '/proc/<pid>/smaps_rollup is unavailable on this host'
          : null,
      counts: countsRead ? countsRead.phases : null,
      countsMeta: countsRead
        ? {
            page1: countsRead.meta,
            singleHostPageVerified: true,
            partition,
            baselineWorkers,
            rounds: roundLifecycle,
          }
        : null,
    };
  } catch (err) {
    if (!memory && sampler) memory = await sampler.stop();
    let tail = '';
    try {
      const st = await page.evaluate(() => window.bench?.getScriptState?.());
      if (st?.logs?.length) tail = `\nLast Fastify logs:\n${st.logs.slice(-15).join('\n')}`;
    } catch {}
    await page
      .evaluate(async () => {
        try {
          window.bench?.removePreviewFrame?.();
        } catch {}
        try {
          await window.bench?.teardown?.();
        } catch {}
      })
      .catch(() => {});
    const roundNote = activeRound > 0 ? ` (round ${activeRound}/${partition.totalRounds})` : '';
    return {
      label,
      kind,
      ok: false,
      error: `${err instanceof Error ? err.message : String(err)}${roundNote}${tail}`,
      chromiumVersion,
      loadBefore,
      loadAfter: harness.readLoadAvg(),
      timingsMs: null,
      metrics: null,
      timingMeta: null,
      memory: collectTiming ? memory : null,
      memoryUnavailableReason: null,
      counts: null,
      countsMeta: null,
    };
  } finally {
    if (swTracker) await swTracker.detach();
    if (browserCdp) await browserCdp.detach().catch(() => {});
    await context.close().catch(() => {});
    await browser.close().catch(() => {});
  }
}

// ---------------------------------------------------------------------------
// Formatting and reporting helpers for additional scenarios
// ---------------------------------------------------------------------------

function fmtMiB(bytes, signed = false) {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return 'n/a';
  const mib = bytes / (1024 * 1024);
  const sign = signed && mib > 0 ? '+' : '';
  return `${sign}${mib.toFixed(1)} MiB`;
}

export function formatMetricValue(value, unit, signed = false) {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'n/a';
  const sign = signed && value > 0 ? '+' : '';
  if (unit === 'ms') {
    if (!signed && Math.abs(value) >= 1000) {
      return `${(value / 1000).toFixed(2)} s (${Math.round(value)} ms)`;
    }
    return `${sign}${value.toFixed(2)} ms`;
  }
  if (unit === 'rps') return `${sign}${value.toFixed(1)} req/s`;
  if (unit === 'bytes') return fmtMiB(value, signed);
  if (unit === 'bytes_per_edit') {
    const kib = value / 1024;
    const kSign = signed && kib > 0 ? '+' : '';
    return `${kSign}${kib.toFixed(1)} KiB/edit`;
  }
  if (unit === 'bytes_per_round') {
    const mib = value / (1024 * 1024);
    const mSign = signed && mib > 0 ? '+' : '';
    return `${mSign}${mib.toFixed(2)} MiB/round`;
  }
  if (unit === 'count') {
    return `${sign}${Number.isInteger(value) ? String(value) : value.toFixed(1)}`;
  }
  return `${sign}${value}`;
}

export function abUnitSpec(unit) {
  if (unit === 'bytes') return { divisor: 1024 * 1024, label: 'MiB', digits: 1 };
  if (unit === 'bytes_per_edit') return { divisor: 1024, label: 'KiB/edit', digits: 1 };
  if (unit === 'bytes_per_round') return { divisor: 1024 * 1024, label: 'MiB/round', digits: 2 };
  if (unit === 'rps') return { divisor: 1, label: 'req/s', digits: 1 };
  if (unit === 'count') return { divisor: 1, label: '', digits: 0 };
  return { divisor: 1, label: 'ms', digits: 2 };
}

function medianOf(runs, getter) {
  const vals = runs
    .filter((r) => r.ok)
    .map(getter)
    .filter((v) => typeof v === 'number' && Number.isFinite(v));
  return vals.length > 0 ? round(median(vals), 2) : null;
}

export function buildScenarioComparison(metricDefs, tabRuns, nodeRuns) {
  return metricDefs.map((def) => {
    const tabVal = medianOf(tabRuns, (r) => r.metrics?.[def.id]);
    const nodeVal = nodeRuns ? medianOf(nodeRuns, (r) => r.metrics?.[def.id]) : null;
    const ratio =
      def.compareRatio && !def.signed && tabVal !== null && nodeVal !== null && nodeVal > 0
        ? round(tabVal / nodeVal, 2)
        : null;
    return {
      metric: def.id,
      label: def.label,
      unit: def.unit,
      direction: def.direction,
      signed: def.signed,
      abGated: def.abGated,
      tabMedian: tabVal,
      nodeMedian: nodeVal,
      tabToNodeRatio: ratio,
      note: def.note ?? null,
    };
  });
}

export function formatScenarioRunSummary(scenario, res) {
  const m = res.metrics ?? {};
  if (scenario === 'fastify') {
    return (
      `ready=${formatMetricValue(m.server_ready, 'ms')}, ` +
      `json_c1=${formatMetricValue(m.get_json_c1_rps, 'rps')} (p50=${formatMetricValue(m.get_json_c1_p50_ms, 'ms')}), ` +
      `json_c6=${formatMetricValue(m.get_json_c6_rps, 'rps')}, ` +
      `echo_c6=${formatMetricValue(m.post_echo_c6_rps, 'rps')}, ` +
      `payload_c6=${formatMetricValue(m.get_payload_c6_rps, 'rps')}, ` +
      `peakPSS=${fmtMiB(res.memory?.peakPssBytes)}`
    );
  }
  if (scenario === 'container-churn') {
    return (
      `round_p50=${formatMetricValue(m.round_p50_ms, 'ms')}, ` +
      `teardown_p50=${formatMetricValue(m.teardown_p50_ms, 'ms')}, ` +
      `peakPSS=${fmtMiB(res.memory?.peakPssBytes)}, ` +
      `growth=${fmtMiB(m.pss_growth_bytes, true)}, ` +
      `slope=${formatMetricValue(m.pss_slope_bytes_per_round, 'bytes_per_round', true)}, ` +
      `hostGrowth=${fmtMiB(m.host_renderer_pss_growth_bytes, true)}, ` +
      `workers=${m.retained_page_workers ?? 'n/a'}, ` +
      `previewSW=${m.retained_preview_sws ?? 'n/a'} ` +
      `(active=${m.retained_active_preview_sws ?? 'n/a'}, ` +
      `redundant=${m.retained_redundant_preview_sws ?? 'n/a'}, ` +
      `stopped=${m.stopped_redundant_preview_sws ?? 'n/a'}), ` +
      `iframes=${m.retained_host_iframes ?? 'n/a'}`
    );
  }
  return (
    `ready=${formatMetricValue(m.server_ready, 'ms')}, ` +
    `edit_p50=${formatMetricValue(m.edit_p50_ms, 'ms')}, ` +
    `drift=${formatMetricValue(m.edit_drift_ms, 'ms', true)}, ` +
    `peakPSS=${fmtMiB(res.memory?.peakPssBytes)}, ` +
    `growth=${fmtMiB(m.pss_growth_bytes, true)}, ` +
    `slope=${formatMetricValue(m.pss_slope_bytes_per_edit, 'bytes_per_edit', true)}`
  );
}

export function printScenarioTimingAndMemory({
  scenario,
  tabRuns,
  nodeRuns,
  comparison,
  distDir,
  nodeVersion,
  orderedRuns,
}) {
  const runsInOrder = orderedRuns ?? [...tabRuns, ...(nodeRuns ?? [])];
  const colWidth = Math.max(26, ...comparison.map((r) => r.metric.length));
  console.log(`\n=== Metrics: ${scenario} (production build: ${distDir}) ===`);
  console.log(`Order: ${runsInOrder.map((r) => r.label).join(', ')}`);
  console.log(
    `${'Metric'.padEnd(colWidth)} ${'Tab median'.padStart(20)} ${`Node ${nodeVersion ?? ''}`.trim().padStart(20)} ${'Tab/Node'.padStart(9)}  Note`,
  );
  for (const row of comparison) {
    const ratioStr = row.tabToNodeRatio !== null ? `${row.tabToNodeRatio.toFixed(2)}x` : 'n/a';
    const tabStr = formatMetricValue(row.tabMedian, row.unit, row.signed);
    const nodeStr = formatMetricValue(row.nodeMedian, row.unit, row.signed);
    console.log(
      `${row.metric.padEnd(colWidth)} ${tabStr.padStart(20)} ${nodeStr.padStart(20)} ${ratioStr.padStart(9)}  ${row.note ?? ''}`,
    );
  }

  if (scenario === 'fastify') {
    console.log('\nLoad phase max latency (median across OK runs):');
    for (const spec of FASTIFY_LOAD_PHASES) {
      const tabMax = medianOf(tabRuns, (r) => r.timingMeta?.loadPhases?.[spec.id]?.maxMs);
      const nodeMax = nodeRuns
        ? medianOf(nodeRuns, (r) => r.timingMeta?.loadPhases?.[spec.id]?.maxMs)
        : null;
      console.log(
        `  ${spec.id.padEnd(18)} tab max=${formatMetricValue(tabMax, 'ms').padStart(10)}  ` +
          `node max=${formatMetricValue(nodeMax, 'ms').padStart(10)}`,
      );
    }
  }

  console.log('\nPer-run load averages (1m/5m/15m, execution order):');
  for (const r of runsInOrder) {
    const status = r.ok ? 'OK' : `FAILED (${r.error.split('\n')[0]})`;
    console.log(
      `  ${r.label.padEnd(18)} ${status}  before=[${r.loadBefore.join(', ')}] after=[${r.loadAfter.join(', ')}]`,
    );
  }

  console.log('\n=== Memory (production build only, /proc/<pid>/smaps_rollup PSS) ===');
  console.log(MEMORY_ACCOUNTING_SUMMARY);
  for (const r of tabRuns) {
    if (!r.memory) {
      console.log(`  ${r.label}: unavailable (${r.memoryUnavailableReason ?? 'run failed'})`);
      continue;
    }
    const m = r.memory;
    const roles = PROCESS_ROLES.filter((role) => m.atPeakByRole[role].processes > 0)
      .map(
        (role) =>
          `${role}=${fmtMiB(m.atPeakByRole[role].pssBytes)} (${m.atPeakByRole[role].processes})`,
      )
      .join(', ');
    console.log(
      `  ${r.label}: peak PSS=${fmtMiB(m.peakPssBytes)} (phase=${m.peakPhase ?? 'idle'}, ` +
        `procs=${m.peakProcessCount}, swapPss=${fmtMiB(m.peakSwapPssBytes)}, ` +
        `samples=${m.sampleCount} @ ${m.intervalMs}ms, avg=${m.meanSampleMs}ms, ` +
        `permErr=${m.permissionErrorCount}, exited=${m.transientExitCount})`,
    );
    console.log(`    at peak by role: ${roles}`);
    if (scenario === 'fastify' && r.timingMeta) {
      console.log(
        `    before_load=${fmtMiB(r.timingMeta.pss_before_load_bytes)} ` +
          `(renderer=${fmtMiB(r.timingMeta.renderer_pss_before_load_bytes)}), ` +
          `after_load=${fmtMiB(r.timingMeta.pss_after_load_bytes)} ` +
          `(renderer=${fmtMiB(r.timingMeta.renderer_pss_after_load_bytes)})`,
      );
    }
    if (scenario === 'edit-session' && r.timingMeta?.memoryCurve?.length) {
      const curve = r.timingMeta.memoryCurve
        .map((cp) => `${cp.label}=${fmtMiB(cp.totalPssBytes)} (ren=${fmtMiB(cp.rendererPssBytes)})`)
        .join(', ');
      console.log(`    curve: ${curve}`);
      const pg = r.timingMeta.postGc;
      if (pg) {
        const pgStr = pg.ok
          ? `${fmtMiB(pg.checkpoint.totalPssBytes)} (ren=${fmtMiB(pg.checkpoint.rendererPssBytes)}, targets=${pg.targetsCollected})`
          : `failed (${pg.error})`;
        console.log(`    post_gc [page targets only, not in settled/peak]: ${pgStr}`);
      }
      const ms = r.timingMeta.memorySummary;
      if (ms) {
        console.log(
          `    renderer growth=${fmtMiB(ms.rendererGrowthBytes, true)}, ` +
            `renderer slope=${formatMetricValue(ms.rendererSlopeBytesPerEdit, 'bytes_per_edit', true)}`,
        );
      }
    }
    if (scenario === 'container-churn' && r.timingMeta) {
      if (r.timingMeta.memoryCurve?.length) {
        const curve = r.timingMeta.memoryCurve
          .map(
            (cp) =>
              `${cp.label}=${fmtMiB(cp.totalPssBytes)} (ren=${fmtMiB(cp.rendererPssBytes)}/${cp.rendererProcesses ?? '?'}, host=${fmtMiB(cp.hostRendererPssBytes)})`,
          )
          .join(', ');
        console.log(`    curve: ${curve}`);
      }
      const pg = r.timingMeta.postGc;
      if (pg) {
        const pgStr = pg.ok
          ? `${fmtMiB(pg.checkpoint.totalPssBytes)} (ren=${fmtMiB(pg.checkpoint.rendererPssBytes)}/${pg.checkpoint.rendererProcesses ?? '?'}, host=${fmtMiB(pg.checkpoint.hostRendererPssBytes)}, targets=${pg.targetsCollected})`
          : `failed (${pg.error})`;
        console.log(`    post_gc [host page target only, not in settled/peak]: ${pgStr}`);
      }
      const ms = r.timingMeta.memorySummary;
      if (ms) {
        console.log(
          `    growth: rN-r1=${fmtMiB(ms.pssRoundGrowthBytes, true)}, ` +
            `settled-r1=${fmtMiB(ms.pssGrowthBytes, true)}, ` +
            `post_gc-r1=${fmtMiB(ms.pssPostGcGrowthBytes, true)}, ` +
            `post_gc-settled=${fmtMiB(ms.pssPostGcDeltaBytes, true)}, ` +
            `slope(1..N)=${formatMetricValue(ms.pssSlopeFullBytesPerRound, 'bytes_per_round', true)}, ` +
            `slope(2..N)=${formatMetricValue(ms.pssSlopeBytesPerRound, 'bytes_per_round', true)}`,
        );
        console.log(
          `    renderer: settled-r1=${fmtMiB(ms.rendererGrowthBytes, true)}, ` +
            `post_gc-r1=${fmtMiB(ms.rendererPostGcGrowthBytes, true)}, ` +
            `slope(1..N)=${formatMetricValue(ms.rendererSlopeFullBytesPerRound, 'bytes_per_round', true)}, ` +
            `slope(2..N)=${formatMetricValue(ms.rendererSlopeBytesPerRound, 'bytes_per_round', true)}`,
        );
        console.log(
          `    host renderer (pid=${r.timingMeta.hostRendererPid ?? 'n/a'}): ` +
            `r1=${fmtMiB(ms.hostRendererAfterRound1Bytes)}, ` +
            `settled=${fmtMiB(ms.hostRendererSettledBytes)}, ` +
            `settled-r1=${fmtMiB(ms.hostRendererGrowthBytes, true)}, ` +
            `post_gc-r1=${fmtMiB(ms.hostRendererPostGcGrowthBytes, true)}, ` +
            `slope(2..N)=${formatMetricValue(ms.hostRendererSlopeBytesPerRound, 'bytes_per_round', true)}`,
        );
      }
      const sw = r.timingMeta.settledWorkers;
      if (sw) {
        const cdpStr = sw.cdpTargets
          ? `, cdp(w=${sw.cdpTargets.workers}, sw=${sw.cdpTargets.serviceWorkers}, ifr=${sw.cdpTargets.iframes})`
          : '';
        const st = sw.previewSwState;
        const swDetail = st
          ? ` (active=${st.activeCount}, redundant=${st.redundantRunningVersionIds.length}, stopped=${r.timingMeta.stoppedRedundantPreviewSws ?? 0})`
          : '';
        console.log(
          `    settled handles: pageWorkers=${sw.pageWorkers}, rootSW=${sw.rootServiceWorkers}, ` +
            `previewSW=${sw.previewServiceWorkers}${swDetail}, hostIframes=${sw.hostIframes}, ` +
            `hostSwRegs=${sw.hostSwRegistrations}${cdpStr}`,
        );
      }
      const rounds = r.timingMeta.rounds ?? [];
      if (rounds.length > 0) {
        console.log('    per-round lifecycle (before -> after teardown):');
        for (const rd of rounds) {
          const rb = rd.resourcesBefore?.ok
            ? `p=${rd.resourcesBefore.value.processes}/fd=${rd.resourcesBefore.value.descriptors}/l=${rd.resourcesBefore.value.listeners}`
            : `err=${rd.resourcesBefore?.code ?? 'closed'}`;
          const ra = rd.resourcesAfter?.ok
            ? `OPEN(p=${rd.resourcesAfter.value.processes})`
            : `closed(${rd.resourcesAfter?.code ?? 'err'})`;
          const swStopNote =
            rd.workersAfter.stoppedRedundantPreviewSws !== undefined
              ? ` (active=${rd.workersAfter.previewSwState?.activeCount ?? '?'}, stopped=${rd.workersAfter.stoppedRedundantPreviewSws})`
              : '';
          console.log(
            `      r${String(rd.roundIndex).padStart(2)}: ` +
              `workers ${rd.workersBefore.pageWorkers}->${rd.workersAfter.pageWorkers} (imm=${rd.workersAfter.pageWorkersImmediate}), ` +
              `previewSW ${rd.workersBefore.previewServiceWorkers}->${rd.workersAfter.previewServiceWorkers}${swStopNote}, ` +
              `iframes ${rd.workersBefore.hostIframes}->${rd.workersAfter.hostIframes}, ` +
              `res ${rb}->${ra}, ` +
              `pss=${fmtMiB(rd.pssAfterBytes)} (host=${fmtMiB(rd.hostRendererPssAfterBytes)}), ` +
              `round=${rd.roundMs.toFixed(0)}ms (td=${rd.teardownMs.toFixed(0)}ms)`,
          );
        }
      }
    }
  }
  if (nodeRuns) {
    for (const r of nodeRuns) {
      if (!r.memory) continue;
      console.log(
        `  ${r.label} (Node server tree only): peak PSS=${fmtMiB(r.memory.peakPssBytes)} ` +
          `(phase=${r.memory.peakPhase ?? 'idle'}, samples=${r.memory.sampleCount}, ` +
          `permErr=${r.memory.permissionErrorCount})`,
      );
      if (scenario === 'fastify' && r.timingMeta) {
        console.log(
          `    before_load=${fmtMiB(r.timingMeta.pss_before_load_bytes)}, ` +
            `after_load=${fmtMiB(r.timingMeta.pss_after_load_bytes)}`,
        );
      }
      if (scenario === 'edit-session' && r.timingMeta?.memoryCurve?.length) {
        const curve = r.timingMeta.memoryCurve
          .map((cp) => `${cp.label}=${fmtMiB(cp.totalPssBytes)}`)
          .join(', ');
        console.log(`    curve: ${curve}`);
      }
    }
  }
}

export function printEditCountsDelta(deltaReport) {
  console.log(
    `\n=== Edit-session early vs late work counts (per edit: early=${deltaReport.earlyCount}, late=${deltaReport.lateCount}) ===`,
  );
  console.log(
    `  ${'Metric'.padEnd(32)} ${'Early/edit'.padStart(12)} ${'Late/edit'.padStart(12)} ${'Delta/edit'.padStart(12)} ${'Ratio'.padStart(8)}`,
  );
  for (const row of deltaReport.perEdit) {
    const sign = row.deltaPerEdit > 0 ? '+' : '';
    const ratioStr = row.ratio !== null ? `${row.ratio.toFixed(3)}x` : 'n/a';
    const flag = row.deltaPerEdit !== 0 ? ' *' : '';
    console.log(
      `  ${row.metric.padEnd(32)} ${row.earlyPerEdit.toFixed(2).padStart(12)} ` +
        `${row.latePerEdit.toFixed(2).padStart(12)} ` +
        `${`${sign}${row.deltaPerEdit.toFixed(2)}`.padStart(12)} ${ratioStr.padStart(8)}${flag}`,
    );
  }
  const changedPaths = deltaReport.distinctPaths.filter((d) => d.delta !== 0);
  if (changedPaths.length > 0) {
    console.log('  Distinct-path window totals that differed (set union, not per-edit):');
    for (const d of changedPaths) {
      const sign = d.delta > 0 ? '+' : '';
      console.log(
        `    ${d.op}: early=${d.earlyDistinct}, late=${d.lateDistinct} (${sign}${d.delta})`,
      );
    }
  } else {
    console.log('  Distinct-path window totals: identical between edits_early and edits_late.');
  }
}

export function printChurnCountsDelta(deltaReport) {
  console.log(
    `\n=== Container-churn round_1 vs rounds_mid (n=${deltaReport.midCount}) vs round_last work counts ===`,
  );
  console.log(
    `  ${'Metric'.padEnd(32)} ${'Round 1'.padStart(12)} ${'Mid/round'.padStart(12)} ${'Round last'.padStart(12)} ${'Last-First'.padStart(12)}`,
  );
  for (const row of deltaReport.perRound) {
    const sign = row.deltaLastVsFirst > 0 ? '+' : '';
    const flag = row.deltaLastVsFirst !== 0 || row.deltaMidVsFirst !== 0 ? ' *' : '';
    console.log(
      `  ${row.metric.padEnd(32)} ${String(row.round1).padStart(12)} ` +
        `${row.midPerRound.toFixed(2).padStart(12)} ` +
        `${String(row.roundLast).padStart(12)} ` +
        `${`${sign}${row.deltaLastVsFirst}`.padStart(12)}${flag}`,
    );
  }
  const changedPaths = deltaReport.distinctPaths.filter((d) => d.deltaLastVsFirst !== 0);
  if (changedPaths.length > 0) {
    console.log('  Distinct-path totals differing between round_1 and round_last:');
    for (const d of changedPaths) {
      const sign = d.deltaLastVsFirst > 0 ? '+' : '';
      console.log(
        `    ${d.op}: round_1=${d.round1Distinct}, mid_union=${d.midDistinct}, round_last=${d.roundLastDistinct} (${sign}${d.deltaLastVsFirst})`,
      );
    }
  } else {
    console.log('  Distinct-path totals: identical between round_1 and round_last.');
  }
}

export function buildAdditionalAbMetrics(scenario, runs) {
  const baseRuns = runs.filter((r) => r.arm === 'base');
  const headRuns = runs.filter((r) => r.arm === 'head');
  const items = [];
  const push = (metric, unit, getter, signed = false) => {
    const baseMedian = medianOf(baseRuns, getter);
    const headMedian = medianOf(headRuns, getter);
    items.push({ metric, unit, signed, baseMedian, headMedian });
  };
  if (scenario === 'fastify') {
    for (const spec of FASTIFY_LOAD_PHASES) {
      push(`${spec.id}_total_ms`, 'ms', (r) => r.metrics?.[`${spec.id}_total_ms`]);
      push(`${spec.id}_max_ms`, 'ms', (r) => r.timingMeta?.loadPhases?.[spec.id]?.maxMs);
    }
    push('pss_before_load_bytes', 'bytes', (r) => r.timingMeta?.pss_before_load_bytes);
    push('pss_after_load_bytes', 'bytes', (r) => r.timingMeta?.pss_after_load_bytes);
  } else if (scenario === 'edit-session') {
    push('server_ready', 'ms', (r) => r.metrics?.server_ready);
    push('first_page', 'ms', (r) => r.metrics?.first_page);
    push('edit_max_ms', 'ms', (r) => r.timingMeta?.latencySummary?.editMaxMs);
    push(
      'pss_post_gc_bytes',
      'bytes',
      (r) => r.timingMeta?.postGc?.checkpoint?.totalPssBytes ?? null,
    );
  } else if (scenario === 'container-churn') {
    push('round_1_ms', 'ms', (r) => r.metrics?.round_1_ms);
    push('round_max_ms', 'ms', (r) => r.timingMeta?.latencySummary?.roundMaxMs);
    push('pss_baseline_bytes', 'bytes', (r) => r.metrics?.pss_baseline_bytes);
    push(
      'pss_slope_full_bytes_per_round',
      'bytes_per_round',
      (r) => r.metrics?.pss_slope_full_bytes_per_round,
      true,
    );
    push('pss_post_gc_bytes', 'bytes', (r) => r.metrics?.pss_post_gc_bytes);
    push('pss_post_gc_growth_bytes', 'bytes', (r) => r.metrics?.pss_post_gc_growth_bytes, true);
    push(
      'host_renderer_pss_after_round_1_bytes',
      'bytes',
      (r) => r.metrics?.host_renderer_pss_after_round_1_bytes,
    );
    push(
      'host_renderer_pss_settled_bytes',
      'bytes',
      (r) => r.metrics?.host_renderer_pss_settled_bytes,
    );
    push(
      'host_renderer_pss_growth_bytes',
      'bytes',
      (r) => r.metrics?.host_renderer_pss_growth_bytes,
      true,
    );
    push(
      'host_renderer_pss_post_gc_growth_bytes',
      'bytes',
      (r) => r.metrics?.host_renderer_pss_post_gc_growth_bytes,
      true,
    );
    push(
      'host_renderer_pss_slope_bytes_per_round',
      'bytes_per_round',
      (r) => r.metrics?.host_renderer_pss_slope_bytes_per_round,
      true,
    );
    push('retained_page_workers', 'count', (r) => r.metrics?.retained_page_workers);
    push('retained_preview_sws', 'count', (r) => r.metrics?.retained_preview_sws);
    push('retained_active_preview_sws', 'count', (r) => r.metrics?.retained_active_preview_sws);
    push(
      'retained_redundant_preview_sws',
      'count',
      (r) => r.metrics?.retained_redundant_preview_sws,
    );
    push('stopped_redundant_preview_sws', 'count', (r) => r.metrics?.stopped_redundant_preview_sws);
    push('retained_host_iframes', 'count', (r) => r.metrics?.retained_host_iframes);
  }
  return items;
}

export function scenarioMetricDefs(scenario) {
  if (scenario === 'fastify') return FASTIFY_METRICS;
  if (scenario === 'edit-session') return EDIT_SESSION_METRICS;
  if (scenario === 'container-churn') return CONTAINER_CHURN_METRICS;
  return null;
}
