import { expect, test } from '@playwright/test';
import type * as RuntimeModule from '../../src/index';

test('worker_threads lifecycle ordering, unref, and port transfer/close parity', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/unref-exit.mjs': `
          import { Worker } from 'node:worker_threads';
          const w = new Worker('setInterval(() => {}, 1000)', { eval: true });
          w.on('message', () => {});
          w.unref();
          console.log('unref-done:' + (w.threadId > 0));
        `,
        '/unref-terminate.mjs': `
          import { Worker } from 'node:worker_threads';
          const w = new Worker('setInterval(() => {}, 1000)', { eval: true });
          await new Promise((r) => w.once('online', r));
          w.unref();
          w.terminate().then((code) => console.log('term:' + code));
        `,
        '/unref-then-on.mjs': `
          import { Worker } from 'node:worker_threads';
          const w = new Worker(
            "setTimeout(() => { require('node:worker_threads').parentPort.postMessage('late'); }, 40); setInterval(() => {}, 1000);",
            { eval: true },
          );
          w.unref();
          const fn = (m) => {
            console.log('got:' + m);
            w.off('message', fn);
          };
          w.on('message', fn);
        `,
        '/deferred-and-order.mjs': `
          import assert from 'node:assert/strict';
          import { Worker, MessageChannel, receiveMessageOnPort } from 'node:worker_threads';

          // Deferred parentPort.on('message') must receive early messages.
          const dw = new Worker(
            "const { parentPort } = require('node:worker_threads'); setTimeout(() => parentPort.on('message', (m) => { parentPort.postMessage('echo:' + m); process.exit(0); }), 30);",
            { eval: true },
          );
          dw.postMessage('early');
          const echoed = await new Promise((r, rej) => { dw.once('error', rej); dw.once('message', r); });
          await new Promise((r) => dw.once('exit', r));
          assert.equal(echoed, 'echo:early');

          // addEventListener without start auto-starts in worker too.
          const aw = new Worker(
            "const { parentPort } = require('node:worker_threads'); setTimeout(() => parentPort.addEventListener('message', (ev) => { parentPort.postMessage('ael:' + ev.data); process.exit(0); }), 20);",
            { eval: true },
          );
          aw.postMessage('hi');
          const aelMsg = await new Promise((r, rej) => { aw.once('error', rej); aw.once('message', r); });
          await new Promise((r) => aw.once('exit', r));
          assert.equal(aelMsg, 'ael:hi');

          // online before message before exit and sync threadId > 0 visible in handlers.
          for (let i = 0; i < 3; i++) {
            const events = [];
            const ow = new Worker(
              "require('node:worker_threads').parentPort.postMessage('fast'); process.exit(0);",
              { eval: true },
            );
            assert.ok(ow.threadId > 0);
            ow.on('online', () => events.push('online:' + (ow.threadId > 0)));
            ow.on('message', (m) => events.push('msg:' + m + ':' + (ow.threadId > 0)));
            await new Promise((r) => ow.once('exit', (c) => { events.push('exit:' + c); r(); }));
            assert.deepEqual(events, ['online:true', 'msg:fast:true', 'exit:0']);
          }

          // Uncaught exception in parent from worker crash still yields ue then exit.
          const ueEvents = [];
          const onUe = (err) => ueEvents.push('ue:' + err.message);
          process.on('uncaughtException', onUe);
          const cw = new Worker("throw new Error('kaboom')", { eval: true });
          await new Promise((r) => cw.once('exit', (c) => { ueEvents.push('exit:' + c); r(); }));
          // Spawn-time bad env key also emits ue then exit via bridge error.
          const bw = new Worker('1', { eval: true, env: { 'A=B': '1' } });
          await new Promise((r) => bw.once('exit', (c) => { ueEvents.push('badexit:' + c); r(); }));
          process.off('uncaughtException', onUe);
          assert.equal(ueEvents[0], 'ue:kaboom');
          assert.equal(ueEvents[1], 'exit:1');
          assert.ok(ueEvents[2].startsWith('ue:'));
          assert.equal(ueEvents[3], 'badexit:1');

          // Transfer after local post and drain preserves ids for second remote post.
          const ch = new MessageChannel();
          const seen = [];
          ch.port2.on('message', (m) => seen.push(m));
          ch.port1.postMessage('first');
          await new Promise((r) => setTimeout(r, 20));
          assert.deepEqual(seen, ['first']);
          const tw = new Worker(
            "const { workerData } = require('node:worker_threads'); workerData.p.postMessage('second'); workerData.p.close();",
            { eval: true, workerData: { p: ch.port1 }, transferList: [ch.port1] },
          );
          const twExit = new Promise((r) => tw.once('exit', r));
          await Promise.all([new Promise((r) => ch.port2.once('close', r)), twExit]);
          assert.deepEqual(seen, ['first', 'second']);

          // Empty transfer with polling receiveMessageOnPort on unstarted main peer.
          const pch = new MessageChannel();
          const pw = new Worker(
            "require('node:worker_threads').workerData.p.postMessage('polled'); setTimeout(() => {}, 500);",
            { eval: true, workerData: { p: pch.port1 }, transferList: [pch.port1] },
          );
          let polled;
          for (let i = 0; i < 100 && !polled; i++) {
            await new Promise((r) => setTimeout(r, 10));
            polled = receiveMessageOnPort(pch.port2);
          }
          assert.deepEqual(polled, { message: 'polled' });
          await pw.terminate();
          pch.port2.close();

          // Graceful exit and terminate both close unowned/live worker-side port.
          const gch = new MessageChannel();
          gch.port1.on('message', () => {});
          const gClosed = new Promise((r) => gch.port1.once('close', r));
          const gw = new Worker('process.exit(0)', {
            eval: true,
            workerData: { p: gch.port2 },
            transferList: [gch.port2],
          });
          await Promise.all([gClosed, new Promise((r) => gw.once('exit', r))]);
          assert.equal(gch.port1.hasRef(), false);

          const tch = new MessageChannel();
          tch.port1.on('message', () => {});
          const tClosed = new Promise((r) => tch.port1.once('close', r));
          const xw = new Worker(
            "require('node:worker_threads').parentPort.postMessage('ready'); setInterval(() => {}, 1000);",
            { eval: true, workerData: { p: tch.port2 }, transferList: [tch.port2] },
          );
          await new Promise((r) => xw.once('message', r));
          let tTimer;
          const tRace = await Promise.race([
            Promise.all([tClosed, xw.terminate()]).then(() => 'ok'),
            new Promise((r) => { tTimer = setTimeout(() => r('tclose-timeout'), 3000); }),
          ]);
          clearTimeout(tTimer);
          if (tRace !== 'ok') tch.port1.close();
          assert.equal(tRace, 'ok');

          // Post then close on port1: port2 close defers until receiveMessageOnPort drains.
          const cch = new MessageChannel();
          let cchClosed = false;
          cch.port2.on('close', () => { cchClosed = true; });
          cch.port1.postMessage('buffered');
          cch.port1.close();
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(cchClosed, false);
          assert.deepEqual(receiveMessageOnPort(cch.port2), { message: 'buffered' });
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(cchClosed, true);

          // ue in message handler does not strand remaining queued messages.
          const dch = new MessageChannel();
          const drainLog = [];
          const ueDrain = (e) => drainLog.push('ue:' + e.message);
          process.on('uncaughtException', ueDrain);
          dch.port2.on('message', (m) => {
            drainLog.push('m:' + m);
            if (m === 1) throw new Error('first-bad');
          });
          dch.port1.postMessage(1);
          dch.port1.postMessage(2);
          await new Promise((r) => setTimeout(r, 40));
          process.off('uncaughtException', ueDrain);
          dch.port1.close();
          dch.port2.close();
          assert.deepEqual(drainLog, ['m:1', 'ue:first-bad', 'm:2']);

          console.log('ALL_OK');
        `,
        '/pending-no-hold.mjs': `
          import { MessageChannel } from 'node:worker_threads';
          const ch = new MessageChannel();
          ch.port1.postMessage('hi');
          console.log('hasRef:' + ch.port1.hasRef());
        `,
        '/ref-only.mjs': `
          import { MessageChannel } from 'node:worker_threads';
          const ch = new MessageChannel();
          ch.port1.ref();
          setTimeout(() => { console.log('held:' + ch.port1.hasRef()); ch.port1.unref(); }, 30).unref();
        `,
      });

      const run = async (file: string) => {
        const p = await container.spawn('node', [file]);
        const exit = await Promise.race([
          p.exit,
          new Promise<number>((r) => setTimeout(() => r(-999), 8000)),
        ]);
        if (exit === -999) {
          throw new Error(`hang in ${file}: out=${p.stdoutText} err=${p.stderrText}`);
        }
        return { exit, out: p.stdoutText.trim(), err: p.stderrText };
      };
      return {
        unrefExit: await run('/unref-exit.mjs'),
        unrefTerm: await run('/unref-terminate.mjs'),
        unrefThenOn: await run('/unref-then-on.mjs'),
        deferred: await run('/deferred-and-order.mjs'),
        pending: await run('/pending-no-hold.mjs'),
        refOnly: await run('/ref-only.mjs'),
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.unrefExit).toEqual({ exit: 0, out: 'unref-done:true', err: '' });
  expect(result.unrefTerm).toEqual({ exit: 0, out: 'term:1', err: '' });
  expect(result.unrefThenOn).toEqual({ exit: 0, out: 'got:late', err: '' });
  expect(result.deferred.err).toBe('');
  expect(result.deferred.exit).toBe(0);
  expect(result.deferred.out).toBe('ALL_OK');
  expect(result.pending).toEqual({ exit: 0, out: 'hasRef:false', err: '' });
  expect(result.refOnly).toEqual({ exit: 0, out: 'held:true', err: '' });
});

test('global channels, marks/structuredClone, scoped BC and locks, environmentData/URL/errors/ipc', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/worker-file.cjs': `
          const { parentPort, getEnvironmentData, resourceLimits, threadId } = require('node:worker_threads');
          parentPort.postMessage({
            env: getEnvironmentData('cfg'),
            foo: process.env.FOO,
            undef: process.env.UNDEF,
            argv: process.argv.slice(1),
            execArgv: process.execArgv,
            oldMb: resourceLimits.maxOldGenerationSizeMb,
            tid: threadId,
          });
        `,
        '/fork-child.mjs': `
          const seen = [];
          const bc = new BroadcastChannel('shared-name');
          bc.onmessage = (ev) => seen.push(ev.data);
          // Would deadlock if locks leaked across fork since parent holds exclusive.
          const lockInfo = await navigator.locks.request('same-lock', async (lock) => {
            const snap = await navigator.locks.query();
            return {
              name: lock.name,
              heldCount: snap.held.filter((e) => e.name === 'same-lock').length,
              totalHeld: snap.held.length,
            };
          });
          bc.postMessage('from-fork');
          await new Promise((r) => setTimeout(r, 40));
          bc.close();
          process.send({ seen, lockInfo });
          process.disconnect();
        `,
        '/fork-ipc.mjs': `
          process.on('message', (msg) => {
            process.send({
              isErr: msg.err instanceof Error,
              errMsg: msg.err.message,
              errCode: msg.err.code,
              fooPlain: Object.getPrototypeOf(msg.foo) === Object.prototype,
              fooX: msg.foo.x,
              boxedType: typeof msg.boxed,
              boxedVal: msg.boxed.valueOf(),
              sabView: [...msg.sabView],
            });
            process.disconnect();
          });
        `,
        '/lock-hang.mjs': `
          navigator.locks.request('hang', () => new Promise(() => {}));
          console.log('after-hang');
        `,
        '/bc-hold.mjs': `
          const bc = new BroadcastChannel('hold-test');
          setTimeout(() => { console.log('bc-held'); bc.unref(); bc.close(); }, 30).unref();
        `,
        '/main.mjs': `
          import assert from 'node:assert/strict';
          import vm from 'node:vm';
          import { fork } from 'node:child_process';
          import { pathToFileURL } from 'node:url';
          import wt, {
            Worker,
            MessageChannel,
            BroadcastChannel as WtBC,
            receiveMessageOnPort,
            moveMessagePortToContext,
            markAsUncloneable,
            markAsUntransferable,
            setEnvironmentData,
          } from 'node:worker_threads';

          // Unified globals and preempting sync receive.
          assert.equal(globalThis.MessageChannel, MessageChannel);
          assert.equal(globalThis.BroadcastChannel, WtBC);
          const gch = new globalThis.MessageChannel();
          assert.equal(typeof gch.port1.on, 'function');
          assert.equal(gch.port1.hasRef(), false);
          let fired = false;
          gch.port2.on('message', () => { fired = true; });
          gch.port1.postMessage('sync');
          assert.deepEqual(receiveMessageOnPort(gch.port2), { message: 'sync' });
          await new Promise((r) => setTimeout(r, 20));
          assert.equal(fired, false);
          gch.port1.close();
          gch.port2.close();

          // structuredClone mark enforcement and selective uncloneable semantics.
          const utAb = new ArrayBuffer(8);
          markAsUntransferable(utAb);
          assert.throws(() => structuredClone(utAb, { transfer: [utAb] }), { name: 'DataCloneError' });
          for (const bad of [{ a: 1 }, new Error('e'), new Blob(['x'])]) {
            markAsUncloneable(bad);
            assert.throws(() => structuredClone(bad), { name: 'DataCloneError' });
          }
          const okAb = new ArrayBuffer(4);
          const okU8 = new Uint8Array([1, 2]);
          const okMap = new Map([['k', 1]]);
          markAsUncloneable(okAb);
          markAsUncloneable(okU8);
          markAsUncloneable(okMap);
          assert.equal(structuredClone(okAb).byteLength, 4);
          assert.deepEqual([...structuredClone(okU8)], [1, 2]);
          assert.equal(structuredClone(okMap).get('k'), 1);

          // structuredClone supports transferring thread ports.
          const scCh = new MessageChannel();
          scCh.port1.postMessage('via-sc');
          const scRes = structuredClone({ p: scCh.port2 }, { transfer: [scCh.port2] });
          assert.deepEqual(receiveMessageOnPort(scRes.p), { message: 'via-sc' });
          assert.equal(receiveMessageOnPort(scCh.port2), undefined);
          scCh.port1.close();
          scRes.p.close();

          // moveMessagePortToContext validates vm context and detaches.
          const mvCh = new MessageChannel();
          assert.throws(() => moveMessagePortToContext(mvCh.port1, {}), {
            code: 'ERR_INVALID_ARG_TYPE',
            message: 'Invalid context argument',
          });
          const ctx = vm.createContext({});
          const moved = moveMessagePortToContext(mvCh.port1, ctx);
          assert.notEqual(moved, mvCh.port1);
          moved.postMessage('moved-ok');
          assert.deepEqual(receiveMessageOnPort(mvCh.port2), { message: 'moved-ok' });
          const inert = moveMessagePortToContext(mvCh.port1, ctx);
          assert.equal(inert instanceof wt.MessagePort, false);
          assert.equal(inert instanceof globalThis.MessagePort, true);
          moved.close();
          mvCh.port2.close();

          // BroadcastChannel within threads works and enforces uncloneable.
          const bcMsgs = [];
          const bc = new BroadcastChannel('shared-name');
          bc.onmessage = (ev) => bcMsgs.push(ev.data);
          const badBc = { nope: true };
          markAsUncloneable(badBc);
          assert.throws(() => bc.postMessage(badBc), { name: 'DataCloneError' });
          const bcw = new Worker(
            "const bc = new BroadcastChannel('shared-name'); bc.postMessage('from-thread'); bc.close();",
            { eval: true },
          );
          await new Promise((r) => bcw.once('exit', r));
          for (let i = 0; i < 40 && bcMsgs.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
          assert.deepEqual(bcMsgs, ['from-thread']);

          // fork() has isolated BC and locks.
          const forkRes = await navigator.locks.request('same-lock', async () => {
            const fp = fork('/fork-child.mjs');
            bc.postMessage('from-parent');
            const msg = await new Promise((r, rej) => { fp.once('error', rej); fp.once('message', r); });
            await new Promise((r) => fp.once('exit', r));
            return msg;
          });
          await new Promise((r) => setTimeout(r, 30));
          bc.close();
          assert.deepEqual(forkRes.seen, []);
          assert.deepEqual(forkRes.lockInfo, { name: 'same-lock', heldCount: 1, totalHeld: 1 });
          assert.deepEqual(bcMsgs, ['from-thread']);

          // Worker input validation, environmentData, URLs, argv/env/resourceLimits/execArgv.
          assert.throws(() => new Worker('foo.js'), { code: 'ERR_WORKER_PATH', name: 'TypeError' });
          assert.throws(() => new Worker(123), { code: 'ERR_INVALID_ARG_TYPE' });
          assert.throws(() => new Worker(new URL('http://example.com/a.js')), { code: 'ERR_INVALID_URL_SCHEME' });
          assert.throws(() => new Worker(new URL('file:///worker-file.cjs'), { eval: true }), {
            code: 'ERR_INVALID_ARG_VALUE',
          });
          assert.throws(() => new Worker('1', { eval: true, env: 123 }), { code: 'ERR_INVALID_ARG_TYPE' });

          setEnvironmentData('bad', () => {});
          assert.throws(() => new Worker('1', { eval: true }), { name: 'DataCloneError' });
          setEnvironmentData('bad', undefined);
          setEnvironmentData('cfg', { a: 2 });
          process.execArgv.push('--no-warnings');
          const fw = new Worker(pathToFileURL('/worker-file.cjs'), {
            env: { FOO: 123, UNDEF: undefined },
            argv: ['hello', 42],
            resourceLimits: { maxOldGenerationSizeMb: 64, bogus: 1 },
            stdin: false,
            trackUnmanagedFds: true,
          });
          const fwTid = fw.threadId;
          assert.ok(fwTid > 0);
          assert.equal(fw.resourceLimits.maxOldGenerationSizeMb, 64);
          setEnvironmentData('cfg', { a: 999 });
          const fwMsg = await new Promise((r, rej) => { fw.once('error', rej); fw.once('message', r); });
          await new Promise((r) => fw.once('exit', r));
          process.execArgv.pop();
          assert.deepEqual(fwMsg, {
            env: { a: 2 },
            foo: '123',
            undef: 'undefined',
            argv: ['/worker-file.cjs', 'hello', '42'],
            execArgv: ['--no-warnings'],
            oldMb: 64,
            tid: fwTid,
          });

          // data: URL worker (plain + base64) and bad mime.
          const du = new Worker(
            new URL("data:text/javascript,import { parentPort } from 'node:worker_threads'; parentPort.postMessage(process.argv);"),
            { argv: ['x'] },
          );
          const duArgv = await new Promise((r, rej) => { du.once('error', rej); du.once('message', r); });
          await new Promise((r) => du.once('exit', r));
          assert.deepEqual(duArgv, [process.execPath, 'x']);

          const b64Src = Buffer.from(
            "import { parentPort } from 'node:worker_threads'; parentPort.postMessage('b64ok');",
          ).toString('base64');
          const db = new Worker(new URL('data:application/javascript;base64,' + b64Src));
          assert.equal(await new Promise((r, rej) => { db.once('error', rej); db.once('message', r); }), 'b64ok');
          await new Promise((r) => db.once('exit', r));

          const badEvs = [];
          const badDu = new Worker(new URL('data:text/plain,hello'));
          badDu.on('online', () => badEvs.push('online'));
          badDu.on('error', (e) => badEvs.push(e.name + ':' + e.code));
          await new Promise((r) => badDu.once('exit', (c) => { badEvs.push('exit:' + c); r(); }));
          assert.deepEqual(badEvs, ['online', 'RangeError:ERR_UNKNOWN_MODULE_FORMAT', 'exit:1']);

          // Error/class/boxed/DOMException/circular-cause through worker postMessage.
          const clw = new Worker(
            "const { parentPort } = require('node:worker_threads'); class Foo { x = 1; get y() { return 2; } } class MyErr extends TypeError { code = 'DROP'; } const ce = new Error('circ'); ce.cause = ce; parentPort.postMessage({ foo: new Foo(), me: new MyErr('oops'), ce, bx: new Boolean(true), de: new DOMException('ab', 'AbortError') });",
            { eval: true },
          );
          const clMsg = await new Promise((r, rej) => { clw.once('error', rej); clw.once('message', r); });
          await new Promise((r) => clw.once('exit', r));
          assert.deepEqual(clMsg.foo, { x: 1 });
          assert.equal(Object.getPrototypeOf(clMsg.foo), Object.prototype);
          assert.ok(clMsg.me instanceof TypeError);
          assert.equal(clMsg.me.message, 'oops');
          assert.equal(clMsg.me.code, undefined);
          assert.equal(clMsg.ce.cause, clMsg.ce);
          assert.equal(typeof clMsg.bx, 'object');
          assert.equal(clMsg.bx.valueOf(), true);
          assert.ok(clMsg.de instanceof DOMException);
          assert.equal(clMsg.de.name, 'AbortError');

          // thread-error propagation keeps type/code/extra/cause/stack and non-Error values.
          const ew = new Worker(
            "const e = new TypeError('boom', { cause: new RangeError('rc') }); e.code = 'MY'; e.extra = 7; throw e;",
            { eval: true },
          );
          const eErr = await new Promise((r) => ew.once('error', r));
          await new Promise((r) => ew.once('exit', r));
          assert.ok(eErr instanceof TypeError);
          assert.equal(eErr.code, 'MY');
          assert.equal(eErr.extra, 7);
          assert.ok(eErr.cause instanceof RangeError);
          assert.equal(eErr.cause.message, 'rc');
          assert.ok(typeof eErr.stack === 'string' && eErr.stack.includes('boom'));

          const nw = new Worker('throw 42', { eval: true });
          assert.equal(await new Promise((r) => nw.once('error', r)), 42);
          await new Promise((r) => nw.once('exit', r));

          // Advanced IPC rejects detached/SAB and downgrades subclass errors + class instances.
          const ip = fork('/fork-ipc.mjs', [], { serialization: 'advanced' });
          const dab = new ArrayBuffer(4);
          structuredClone(null, { transfer: [dab] });
          assert.throws(() => ip.send({ dab }), /detached/);
          assert.throws(() => ip.send(new SharedArrayBuffer(4)), /SharedArrayBuffer/);
          class MyErr extends Error { code = 'GONE'; }
          class Foo { x = 9; }
          const sab = new SharedArrayBuffer(2);
          new Uint8Array(sab).set([7, 8]);
          ip.send({ err: new MyErr('ipc-err'), foo: new Foo(), boxed: Object(5n), sabView: new Uint8Array(sab) });
          const ipRes = await new Promise((r, rej) => { ip.once('error', rej); ip.once('message', r); });
          await new Promise((r) => ip.once('exit', r));
          assert.deepEqual(ipRes, {
            isErr: true,
            errMsg: 'ipc-err',
            errCode: undefined,
            fooPlain: true,
            fooX: 9,
            boxedType: 'object',
            boxedVal: 5n,
            sabView: [7, 8],
          });

          // moveMessagePortToContext(parentPort) keeps exit ordered behind sent messages; no close on source.
          const mpw = new Worker(
            "const vm = require('node:vm'); const { parentPort, moveMessagePortToContext } = require('node:worker_threads'); const mp = moveMessagePortToContext(parentPort, vm.createContext({})); mp.postMessage('via-moved-pp'); process.exit(0);",
            { eval: true },
          );
          const mpEvs = [];
          mpw.on('message', (m) => mpEvs.push(m));
          await new Promise((r, rej) => { mpw.once('error', rej); mpw.once('exit', (c) => { mpEvs.push('exit:' + c); r(); }); });
          assert.deepEqual(mpEvs, ['via-moved-pp', 'exit:0']);

          // Non-move detach emits async close; move does not.
          const nc1 = new MessageChannel();
          const nc2 = new MessageChannel();
          let closeOnPost = false;
          let closeOnMove = false;
          nc1.port2.on('close', () => { closeOnPost = true; });
          nc1.port1.on('close', () => { closeOnMove = true; });
          const mv1 = moveMessagePortToContext(nc1.port1, ctx);
          nc2.port1.postMessage({ p: nc1.port2 }, [nc1.port2]);
          assert.equal(closeOnPost, false);
          await new Promise((r) => setTimeout(r, 10));
          assert.equal(closeOnPost, true);
          assert.equal(closeOnMove, false);
          mv1.close();
          nc2.port1.close();
          nc2.port2.close();

          // Malformed padded base64 data URL -> ERR_INVALID_URL; unpadded YWM ok.
          const badPad = new Worker(new URL('data:text/javascript;base64,YW='));
          const badPadErr = await new Promise((r) => badPad.once('error', r));
          await new Promise((r) => badPad.once('exit', r));
          assert.equal(badPadErr.code, 'ERR_INVALID_URL');

          // Boxed symbol and renamed TypeError subclass uncaught.
          assert.throws(() => structuredClone(Object(Symbol('x'))), { name: 'DataCloneError' });
          const subTw = new Worker(
            "class M extends TypeError { name = 'M'; } throw new M('typed');",
            { eval: true },
          );
          const subTErr = await new Promise((r) => subTw.once('error', r));
          await new Promise((r) => subTw.once('exit', r));
          assert.ok(subTErr instanceof TypeError);
          assert.equal(subTErr.name, 'M');

          // Forwarding both ends of a pair to main then terminating worker does not spuriously close pair.
          const fbw = new Worker(
            "const { MessageChannel, parentPort } = require('node:worker_threads'); const ch = new MessageChannel(); parentPort.postMessage({ a: ch.port1, b: ch.port2 }, [ch.port1, ch.port2]); setInterval(() => {}, 1000);",
            { eval: true },
          );
          const fbMsg = await new Promise((r, rej) => { fbw.once('error', rej); fbw.once('message', r); });
          let fbSpurious = false;
          fbMsg.a.on('close', () => { fbSpurious = true; });
          await fbw.terminate();
          await new Promise((r) => setTimeout(r, 120));
          assert.equal(fbSpurious, false);
          fbMsg.a.postMessage('ping');
          let fbGot;
          for (let i = 0; i < 30 && !fbGot; i++) {
            await new Promise((r) => setTimeout(r, 5));
            fbGot = receiveMessageOnPort(fbMsg.b);
          }
          assert.deepEqual(fbGot, { message: 'ping' });
          fbMsg.a.close();
          fbMsg.b.close();

          // Uncaught handler throw in worker exits 1, MessagePort inspect shows active state,
          // and duplicate ArrayBuffer in transferList reports DataCloneError.
          const throwInUncaught = new Worker(
            "process.on('uncaughtException', () => { throw new Error('inner'); }); throw new Error('outer');",
            { eval: true },
          );
          const [tiuErr, tiuCode] = await Promise.all([
            new Promise((r) => throwInUncaught.once('error', r)),
            new Promise((r) => throwInUncaught.once('exit', r)),
          ]);
          assert.equal(tiuErr.message, 'inner');
          assert.equal(tiuCode, 1);

          const utilMod = await import('node:util');
          const inspCh = new MessageChannel();
          assert.ok(utilMod.inspect(inspCh.port1).includes('active: true'));
          const dupAb = new ArrayBuffer(8);
          assert.throws(() => inspCh.port1.postMessage(dupAb, [dupAb, dupAb]), {
            name: 'DataCloneError',
            message: 'Transfer list contains duplicate ArrayBuffer',
          });
          inspCh.port1.close();
          await new Promise((r) => setTimeout(r, 20));
          assert.ok(utilMod.inspect(inspCh.port1).includes('active: false'));

          console.log('ALL_OK_2');
        `,
      });

      const run = async (file: string) => {
        const p = await container.spawn('node', [file]);
        return { exit: await p.exit, out: p.stdoutText.trim(), err: p.stderrText };
      };
      return {
        lockHang: await run('/lock-hang.mjs'),
        bcHold: await run('/bc-hold.mjs'),
        main: await run('/main.mjs'),
      };
    } finally {
      await container.teardown();
    }
  });

  expect(result.lockHang).toEqual({ exit: 0, out: 'after-hang', err: '' });
  expect(result.bcHold).toEqual({ exit: 0, out: 'bc-held', err: '' });
  expect(result.main.err).toBe('');
  expect(result.main.exit).toBe(0);
  expect(result.main.out).toBe('ALL_OK_2');
});

test('MessageEvent accepts ThreadPorts, moveMessagePortToContext checks closed ports, close drains queued messages, and events.once handles minimal emitters', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/check.mjs': `
          import assert from 'node:assert/strict';
          import { once } from 'node:events';
          import {
            MessageChannel,
            moveMessagePortToContext,
            postMessageToThread,
            threadId,
          } from 'node:worker_threads';

          const { port1: dummyPort, port2: dummyPeer } = new MessageChannel();
          const errEv = new MessageEvent('messageerror', { lastEventId: 'foo', source: dummyPort });
          assert.strictEqual(errEv.source, dummyPort);
          assert.deepStrictEqual(errEv.ports, []);
          const msgEv = new MessageEvent('message', { origin: 1, lastEventId: 0, ports: [dummyPort], source: null });
          assert.strictEqual(msgEv.origin, '1');
          assert.strictEqual(msgEv.lastEventId, '0');
          assert.strictEqual(msgEv.source, null);
          assert.deepStrictEqual(msgEv.ports, [dummyPort]);
          assert.ok(msgEv instanceof Event);

          assert.throws(() => new MessageEvent('message', { source: {} }), {
            name: 'TypeError',
            message: /Expected eventInitDict\\.source/,
          });
          assert.throws(() => new MessageEvent('message', { ports: 0 }), {
            name: 'TypeError',
            message: /is not iterable/,
          });
          assert.throws(() => new MessageEvent('message', { ports: [{}] }), {
            name: 'TypeError',
            message: /Expected eventInitDict\\.ports/,
          });

          dummyPeer.close();
          assert.throws(() => moveMessagePortToContext(dummyPeer, {}), {
            code: 'ERR_CLOSED_MESSAGE_PORT',
            message: 'Cannot send data on closed MessagePort',
          });
          assert.throws(() => moveMessagePortToContext(dummyPort, {}), {
            code: 'ERR_INVALID_ARG_TYPE',
          });
          dummyPort.close();

          const { port1, port2 } = new MessageChannel();
          const delivered = [];
          await new Promise((resolve) => {
            port1.on('message', (v) => {
              delivered.push(v);
              port1.close();
              if (delivered.length === 2) resolve();
            });
            port2.postMessage('foo');
            port2.postMessage('bar');
          });
          assert.deepStrictEqual(delivered, ['foo', 'bar']);
          port2.close();

          await assert.rejects(() => postMessageToThread(threadId), {
            code: 'ERR_WORKER_MESSAGING_SAME_THREAD',
          });
          await assert.rejects(() => postMessageToThread(Date.now()), {
            code: 'ERR_WORKER_MESSAGING_FAILED',
          });

          // Minimal emitter exposing on/once/emit without removeListener (like tinypool ThreadWorker).
          const handlers = new Map();
          const minimal = {
            on(ev, fn) { handlers.set(ev, fn); },
            once(ev, fn) { handlers.set(ev, fn); },
            emit(ev, val) { handlers.get(ev)?.(val); },
          };
          const pOnce = once(minimal, 'done');
          minimal.emit('error', new Error('minimal-boom'));
          await assert.rejects(pOnce, { message: 'minimal-boom' });

          console.log('WT_PARITY_OK');
        `,
      });
      const proc = await container.spawn('node', ['/check.mjs']);
      return { exit: await proc.exit, out: proc.stdoutText.trim(), err: proc.stderrText.trim() };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.err).toBe('');
  expect(result.exit).toBe(0);
  expect(result.out).toBe('WT_PARITY_OK');
});

test('worker parity: postMessageToThread relay, BroadcastChannel order, MessageEvent ports, and worker unsupported ops', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/worker-msg.mjs': `
          import assert from 'node:assert/strict';
          import { BroadcastChannel, MessageChannel, Worker, postMessageToThread, receiveMessageOnPort, threadId } from 'node:worker_threads';
          import { inspect } from 'node:util';
          import { once } from 'node:events';

          // BroadcastChannel creation-order delivery, receiveMessageOnPort, inspect.
          const c1 = new BroadcastChannel('bc-order');
          const c2 = new BroadcastChannel('bc-order');
          const c3 = new BroadcastChannel('bc-order');
          const seen = [];
          await new Promise((resolve) => {
            const onMsg = (ev) => {
              seen.push(ev.data);
              if (seen.length === 6) resolve();
            };
            c1.onmessage = onMsg;
            c2.onmessage = onMsg;
            c3.onmessage = onMsg;
            c1.postMessage('from c1');
            c3.postMessage('from c3');
            c2.postMessage('done');
          });
          assert.deepStrictEqual(seen, ['from c3', 'done', 'from c1', 'from c3', 'from c1', 'done']);
          c1.close();
          c2.close();
          c3.close();

          const r1 = new BroadcastChannel('bc-recv');
          const r2 = new BroadcastChannel('bc-recv');
          r1.postMessage('queued');
          assert.strictEqual(receiveMessageOnPort(r2).message, 'queued');
          assert.strictEqual(receiveMessageOnPort(r2), undefined);
          assert.strictEqual(inspect(r1), "BroadcastChannel { name: 'bc-recv', active: true }");
          r1.close();
          assert.strictEqual(inspect(r1), "BroadcastChannel { name: 'bc-recv', active: false }");
          r2.close();

          // MessageEvent#ports and transfer-target warning.
          const mc1 = new MessageChannel();
          const mc2 = new MessageChannel();
          mc1.port1.postMessage({ port: mc2.port2 }, [mc2.port2]);
          const ev = await new Promise((resolve) => {
            mc1.port2.addEventListener('message', resolve);
          });
          assert.strictEqual(ev.ports.length, 1);
          mc1.port1.close();
          mc2.port1.close();

          const wPromise = new Promise((resolve) => {
            process.once('warning', (w) => resolve(w.message));
          });
          const selfCh = new MessageChannel();
          const ab = new ArrayBuffer(8);
          selfCh.port2.onmessage = () => {};
          selfCh.port2.postMessage(null, [selfCh.port1, ab]);
          assert.strictEqual(ab.byteLength, 0);
          assert.match(await wPromise, /target port was posted to itself/);

          // Worker-side postMessageToThread relay with MessagePort transfer.
          const echoWorker = new Worker(\`
            const { parentPort } = require('node:worker_threads');
            process.on('workerMessage', ({ replyPort, payload }, source) => {
              replyPort.postMessage({ payload, source });
              replyPort.close();
            });
            parentPort.postMessage('ready');
          \`, { eval: true });
          const relay = new MessageChannel();
          await postMessageToThread(echoWorker.threadId, { replyPort: relay.port2, payload: 'hi' }, [relay.port2]);
          const [reply] = await once(relay.port1, 'message');
          assert.deepStrictEqual(reply, { payload: 'hi', source: threadId });
          relay.port1.close();
          await echoWorker.terminate();

          // Handler throw -> ERR_WORKER_MESSAGING_ERRORED.
          const throwWorker = new Worker(\`
            process.on('workerMessage', () => { throw new Error('boom'); });
          \`, { eval: true });
          await assert.rejects(
            () => postMessageToThread(throwWorker.threadId, 'x'),
            { name: 'Error', code: 'ERR_WORKER_MESSAGING_ERRORED' },
          );
          await throwWorker.terminate();

          // Blocked worker -> ERR_WORKER_MESSAGING_TIMEOUT.
          const sab = new SharedArrayBuffer(4);
          const view = new Int32Array(sab);
          const blockWorker = new Worker(\`
            const { workerData } = require('node:worker_threads');
            Atomics.wait(new Int32Array(workerData.sab), 0, 0);
          \`, { eval: true, workerData: { sab } });
          await assert.rejects(
            () => postMessageToThread(blockWorker.threadId, 0, 150),
            { name: 'Error', code: 'ERR_WORKER_MESSAGING_TIMEOUT' },
          );
          Atomics.store(view, 0, 1);
          Atomics.notify(view, 0);
          await once(blockWorker, 'exit');

          // Worker unsupported operations.
          const opsWorker = new Worker(\`
            const assert = require('node:assert/strict');
            const { parentPort } = require('node:worker_threads');
            assert.throws(() => process.umask(0o600), { code: 'ERR_WORKER_UNSUPPORTED_OPERATION' });
            assert.throws(() => process.execve('/bin/node', [], {}), { name: 'TypeError', code: 'ERR_WORKER_UNSUPPORTED_OPERATION' });
            assert.throws(() => process.chdir('/'), { code: 'ERR_WORKER_UNSUPPORTED_OPERATION' });
            assert.throws(() => process.abort(), { code: 'ERR_WORKER_UNSUPPORTED_OPERATION' });
            parentPort.postMessage('OPS_OK');
          \`, { eval: true });
          const [opsMsg] = await once(opsWorker, 'message');
          assert.strictEqual(opsMsg, 'OPS_OK');
          await once(opsWorker, 'exit');

          console.log('WORKER_PARITY_E2E_OK');
        `,
      });
      const proc = await container.spawn('node', ['/worker-msg.mjs']);
      return { exit: await proc.exit, out: proc.stdoutText.trim(), err: proc.stderrText.trim() };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.out).toBe('WORKER_PARITY_E2E_OK');
  expect(result.exit).toBe(0);
  expect(result.err).toContain('The target port was posted to itself');
});

test('worker_threads shares WebAssembly.Memory, WebAssembly.Module, and large shared buffers', async ({
  page,
}) => {
  await page.goto('/');
  const result = await page.evaluate(async () => {
    const runtimeUrl = '/runtime.js';
    const { BrowserContainer } = (await import(runtimeUrl)) as typeof RuntimeModule;
    const container = await BrowserContainer.boot();
    try {
      await container.mount({
        '/wasm-threads.mjs': `
          import assert from 'node:assert/strict';
          import { MessageChannel, Worker } from 'node:worker_threads';

          // (module
          //   (import "e" "m" (memory 1 2 shared))
          //   (func (export "add") (param i32) (result i32)
          //     (i32.atomic.rmw.add (i32.const 0) (local.get 0))))
          const wasmBytes = new Uint8Array([
            0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
            0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7f,
            0x02, 0x09, 0x01, 0x01, 0x65, 0x01, 0x6d, 0x02, 0x03, 0x01, 0x02,
            0x03, 0x02, 0x01, 0x00,
            0x07, 0x07, 0x01, 0x03, 0x61, 0x64, 0x64, 0x00, 0x00,
            0x0a, 0x0c, 0x01, 0x0a, 0x00, 0x41, 0x00, 0x20, 0x00, 0xfe, 0x1e, 0x02, 0x00, 0x0b,
          ]);
          const mod = new WebAssembly.Module(wasmBytes);
          const mem = new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true });
          const view = new Int32Array(mem.buffer);
          Atomics.store(view, 0, 10);

          // Unshared memory is still rejected in both workerData and postMessage.
          const unshared = new WebAssembly.Memory({ initial: 1, maximum: 1 });
          assert.throws(() => new Worker('', { eval: true, workerData: unshared }), {
            name: 'DataCloneError',
          });

          // Thread 1 receives shared memory, module, and a 64 MiB SAB via workerData.
          const sab64 = new SharedArrayBuffer(64 * 1024 * 1024);
          new Int32Array(sab64)[0] = 77;
          const w1 = new Worker(\`
            const { parentPort, workerData } = require('node:worker_threads');
            const inst = new WebAssembly.Instance(workerData.mod, { e: { m: workerData.mem } });
            inst.exports.add(15);
            const sabView = new Int32Array(workerData.sab64);
            Atomics.add(sabView, 0, 3);
            parentPort.postMessage({
              memTag: Object.prototype.toString.call(workerData.mem),
              modTag: Object.prototype.toString.call(workerData.mod),
              sabLen: workerData.sab64.byteLength,
            });
          \`, { eval: true, workerData: { mem, mod, sab64 } });

          // Thread 2 receives shared memory, module, a transferred MessagePort,
          // and a 4-byte view over >1 GiB shared Wasm memory via postMessage.
          const over1GiB = new WebAssembly.Memory({ initial: 16385, maximum: 65536, shared: true });
          const hugeView = new Int32Array(over1GiB.buffer, 0, 1);
          Atomics.store(hugeView, 0, 5);
          const ch = new MessageChannel();
          const w2 = new Worker(\`
            const { parentPort } = require('node:worker_threads');
            parentPort.once('message', ({ mem, mod, port, hugeView }) => {
              const inst = new WebAssembly.Instance(mod, { e: { m: mem } });
              inst.exports.add(20);
              mem.grow(1);
              Atomics.add(hugeView, 0, 7);
              port.postMessage({
                memTag: Object.prototype.toString.call(mem),
                modTag: Object.prototype.toString.call(mod),
                hugeBufLen: hugeView.buffer.byteLength,
                hugeLen: hugeView.length,
              });
              port.close();
            });
          \`, { eval: true });
          assert.throws(() => w2.postMessage(unshared), { name: 'DataCloneError' });
          w2.postMessage({ mem, mod, port: ch.port2, hugeView }, [ch.port2]);

          const [r1, r2, e1, e2] = await Promise.all([
            new Promise((r, rej) => { w1.once('error', rej); w1.once('message', r); }),
            new Promise((r, rej) => { w2.once('error', rej); ch.port1.once('message', r); }),
            new Promise((r, rej) => { w1.once('error', rej); w1.once('exit', r); }),
            new Promise((r, rej) => { w2.once('error', rej); w2.once('exit', r); }),
          ]);
          ch.port1.close();

          assert.deepStrictEqual(r1, {
            memTag: '[object WebAssembly.Memory]',
            modTag: '[object WebAssembly.Module]',
            sabLen: 64 * 1024 * 1024,
          });
          assert.deepStrictEqual(r2, {
            memTag: '[object WebAssembly.Memory]',
            modTag: '[object WebAssembly.Module]',
            hugeBufLen: 16385 * 65536,
            hugeLen: 1,
          });
          assert.strictEqual(e1, 0);
          assert.strictEqual(e2, 0);
          assert.strictEqual(Atomics.load(new Int32Array(mem.buffer), 0), 45);
          assert.strictEqual(mem.buffer.byteLength, 2 * 65536);
          assert.strictEqual(Atomics.load(new Int32Array(sab64), 0), 80);
          assert.strictEqual(Atomics.load(hugeView, 0), 12);

          console.log('WASM_THREADS_OK');
        `,
      });
      const proc = await container.spawn('node', ['/wasm-threads.mjs']);
      const exit = await Promise.race([
        proc.exit,
        new Promise<number>((r) => setTimeout(() => r(-999), 15000)),
      ]);
      return { exit, out: proc.stdoutText.trim(), err: proc.stderrText.trim() };
    } finally {
      await container.teardown().catch(() => {});
    }
  });
  expect(result.err).toBe('');
  expect(result.exit).toBe(0);
  expect(result.out).toBe('WASM_THREADS_OK');
});
