import crypto from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';

const port = Number(process.env.CONFORMANCE_PORT || 0);

const stats = {
  disconnectObserved: false,
  backpressureTriggered: false,
  backpressureEventCount: 0,
  backpressureBytes: 0,
  backpressureSha256: '',
};

const pageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>sse-backpressure</title></head>
<body>
<script>
(async () => {
  try {
    const resolveUrl = (rel) => new URL(rel, location.href).href;

    async function sha256Hex(chunks) {
      let total = 0;
      for (const c of chunks) total += c.byteLength;
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of chunks) {
        merged.set(c, off);
        off += c.byteLength;
      }
      const digest = await crypto.subtle.digest('SHA-256', merged);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    // 1. Standard EventSource SSE streaming (named events, multi-line data, ids)
    const sseEvents = await new Promise((resolve, reject) => {
      const received = [];
      const es = new EventSource(resolveUrl('sse'));
      const timer = setTimeout(() => {
        es.close();
        reject(new Error('SSE stream timed out'));
      }, 8000);
      es.addEventListener('update', (ev) => {
        received.push({ type: 'update', id: ev.lastEventId, data: ev.data });
      });
      es.onmessage = (ev) => {
        received.push({ type: 'message', id: ev.lastEventId, data: ev.data });
      };
      es.addEventListener('done', (ev) => {
        received.push({ type: 'done', id: ev.lastEventId, data: ev.data });
        clearTimeout(timer);
        es.close();
        resolve(received);
      });
      es.onerror = () => {
        clearTimeout(timer);
        es.close();
        reject(new Error('SSE stream errored before done'));
      };
    });

    // 2. Client disconnect detection on an open SSE stream
    await new Promise((resolve, reject) => {
      const es = new EventSource(resolveUrl('sse-disconnect'));
      const timer = setTimeout(() => {
        es.close();
        reject(new Error('SSE disconnect setup timed out'));
      }, 8000);
      es.onmessage = (ev) => {
        if (ev.data === 'connected') {
          clearTimeout(timer);
          es.close();
          resolve();
        }
      };
      es.onerror = () => {
        clearTimeout(timer);
        es.close();
        reject(new Error('SSE disconnect stream errored'));
      };
    });

    // Wait for server to observe the closed SSE connection
    let disconnectObserved = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = await fetch(resolveUrl('stats')).then((r) => r.json());
      if (current.disconnectObserved) {
        disconnectObserved = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }

    // 3. Slow consumer reading a large SSE stream to exercise backpressure & drain
    const bpRes = await fetch(resolveUrl('backpressure'), {
      headers: { accept: 'text/event-stream' },
    });
    const reader = bpRes.body.getReader();
    const rawChunks = [];
    let totalBytes = 0;

    const first = await reader.read();
    if (!first.done && first.value) {
      rawChunks.push(first.value);
      totalBytes += first.value.byteLength;
    }
    // Pause reading so the server fills its writable/window buffer and awaits drain.
    await new Promise((r) => setTimeout(r, 60));

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      rawChunks.push(value);
      totalBytes += value.byteLength;
    }

    const clientSha = await sha256Hex(rawChunks);
    const fullText = new TextDecoder().decode(
      (() => {
        const merged = new Uint8Array(totalBytes);
        let off = 0;
        for (const c of rawChunks) {
          merged.set(c, off);
          off += c.byteLength;
        }
        return merged;
      })(),
    );
    const parsedFrames = fullText
      .trim()
      .split('\\n\\n')
      .filter((block) => block.includes('data: '));
    const serverStats = await fetch(resolveUrl('stats')).then((r) => r.json());

    window.__conformanceResult = {
      sseEvents,
      disconnectObserved,
      backpressure: {
        status: bpRes.status,
        contentType: bpRes.headers.get('content-type'),
        frameCount: parsedFrames.length,
        firstStartsWith: parsedFrames[0].slice(0, 18),
        lastStartsWith: parsedFrames[parsedFrames.length - 1].slice(0, 19),
        totalBytes,
        serverBytesMatch: totalBytes === serverStats.backpressureBytes,
        shaMatches: clientSha === serverStats.backpressureSha256,
        backpressureTriggered: serverStats.backpressureTriggered,
      },
    };
  } catch (err) {
    window.__conformanceError = err instanceof Error ? err.message : String(err);
  }
})();
</script>
</body>
</html>`;

const server = http.createServer(async (req, res) => {
  const url = req.url || '/';
  if (url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
    return;
  }
  if (url === '/sse') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    res.write('id: 1\nevent: update\ndata: alpha\n\n');
    setTimeout(() => {
      res.write('id: 2\ndata: line1\ndata: line2\n\n');
      setTimeout(() => {
        res.write('id: 3\nevent: done\ndata: gamma\n\n');
        res.end();
      }, 15);
    }, 15);
    return;
  }
  if (url === '/sse-disconnect') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    res.write('data: connected\n\n');
    const keepalive = setInterval(() => {
      if (!res.destroyed && !res.writableEnded) {
        res.write(': keepalive\n\n');
      }
    }, 250);
    res.on('close', () => {
      clearInterval(keepalive);
      stats.disconnectObserved = true;
    });
    return;
  }
  if (url === '/backpressure') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
    });
    const hash = crypto.createHash('sha256');
    let writtenBytes = 0;
    let drains = 0;
    const totalEvents = 24;
    const pad = 'p'.repeat(16300);
    for (let i = 0; i < totalEvents; i++) {
      const frame = `id: ${String(i).padStart(2, '0')}\ndata: seq-${String(i).padStart(2, '0')}:${pad}\n\n`;
      const buf = Buffer.from(frame, 'utf8');
      hash.update(buf);
      writtenBytes += buf.length;
      if (!res.write(buf)) {
        drains++;
        await once(res, 'drain');
      }
    }
    stats.backpressureTriggered = drains > 0;
    stats.backpressureEventCount = totalEvents;
    stats.backpressureBytes = writtenBytes;
    stats.backpressureSha256 = hash.digest('hex');
    res.end();
    return;
  }
  if (url === '/stats') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(stats));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`READY ${actualPort}`);
});
