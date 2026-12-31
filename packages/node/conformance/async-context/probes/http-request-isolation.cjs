'use strict';
const { AsyncLocalStorage, AsyncResource } = require('node:async_hooks');
const http = require('node:http');

const als = new AsyncLocalStorage();
const cur = () => als.getStore() ?? null;
const port = Number(process.env.CONFORMANCE_PORT || 0);
const delay = (ms) => new Promise((r) => setTimeout(r, ms));

const pageHtml = `<!doctype html>
<html><body><script>
(async () => {
  try {
    const u = (rel) => new URL(rel, location.href).href;
    const batch = await Promise.all([
      fetch(u('req?id=A&ms=30')).then((r) => r.json()),
      fetch(u('req?id=B&ms=5')).then((r) => r.json()),
      fetch(u('req?id=C&ms=20&enter=1')).then((r) => r.json()),
      fetch(u('req?id=D&ms=10&exit=1')).then((r) => r.json()),
      fetch(u('post?id=P1'), { method: 'POST', body: 'hello-p1' }).then((r) => r.json()),
      fetch(u('post?id=P2'), { method: 'POST', body: 'hello-p2' }).then((r) => r.json()),
      fetch(u('err?id=E1')).then(async (r) => ({ status: r.status, body: await r.json() })),
      fetch(u('chunk?id=S1')).then((r) => r.text()),
    ]);
    const disabled = await fetch(u('req?id=DIS&ms=5&disable=1')).then((r) => r.json());
    const followUp = await fetch(u('req?id=AFTER&ms=2')).then((r) => r.json());
    window.__conformanceResult = { batch, disabled, followUp };
  } catch (err) {
    window.__conformanceError = String(err && err.stack ? err.stack : err);
  }
})();
</script></body></html>`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (url.pathname === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
    return;
  }
  const pre = cur();
  const id = url.searchParams.get('id') || 'none';
  if (url.pathname === '/req') {
    const ms = Number(url.searchParams.get('ms') || 5);
    const doEnter = url.searchParams.get('enter') === '1';
    const doExit = url.searchParams.get('exit') === '1';
    const doDisable = url.searchParams.get('disable') === '1';
    if (doEnter) {
      als.enterWith('enter-' + id);
      await delay(ms);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, pre, after: cur() }));
      return;
    }
    await als.run(id, async () => {
      const ar = new AsyncResource('ReqRes');
      await delay(ms);
      const mid = cur();
      const exited = doExit
        ? await als.exit(async () => {
            await null;
            return cur();
          })
        : undefined;
      if (doDisable) als.disable();
      await null;
      const post = cur();
      const viaAr = ar.runInAsyncScope(cur);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, pre, mid, ...(doExit ? { exited } : {}), post, viaAr }));
    });
    return;
  }
  if (url.pathname === '/post') {
    await als.run(id, async () => {
      const chunks = [];
      for await (const chunk of req) {
        chunks.push(Buffer.from(chunk).toString('utf8'));
      }
      await delay(5);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ id, pre, body: chunks.join(''), after: cur() }));
    });
    return;
  }
  if (url.pathname === '/err') {
    await als.run(id, async () => {
      try {
        await delay(5);
        throw new Error('boom');
      } catch (err) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id, pre, msg: err.message, store: cur() }));
      }
    });
    return;
  }
  if (url.pathname === '/chunk') {
    await als.run(id, async () => {
      res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
      res.write('1:' + cur() + ',');
      await delay(10);
      res.write('2:' + cur() + ',');
      await null;
      res.end('3:' + cur());
    });
    return;
  }
  res.writeHead(404).end('not found');
});

server.listen(port, '127.0.0.1', () => {
  console.log('READY ' + server.address().port);
});
