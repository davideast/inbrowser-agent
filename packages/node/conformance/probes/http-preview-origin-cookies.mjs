import http from 'node:http';
import zlib from 'node:zlib';

const port = Number(process.env.CONFORMANCE_PORT || 0);

const pageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>preview-origin-cookies</title></head>
<body>
<script>
(async () => {
  function parseCookies(raw) {
    const map = {};
    for (const part of String(raw || '').split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const idx = trimmed.indexOf('=');
      if (idx < 0) map[''] = trimmed;
      else map[trimmed.slice(0, idx)] = trimmed.slice(idx + 1);
    }
    return Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
  }

  function cookieNamesOrder(raw) {
    return String(raw || '')
      .split(';')
      .map((p) => p.trim())
      .filter(Boolean)
      .map((p) => {
        const idx = p.indexOf('=');
        return idx < 0 ? p : p.slice(0, idx);
      });
  }

  try {
    const initialPathname = location.pathname;

    // 1. Set initial cookie set via Set-Cookie headers
    const setRes = await fetch('/set-initial');
    if (!setRes.ok) throw new Error('set-initial failed: ' + setRes.status);

    const docAfterInitial = parseCookies(document.cookie);
    const apiAfterInitial = await fetch('/api/cookies').then((r) => r.json());
    const areaAfterInitial = await fetch('/area/sub').then((r) => r.json());
    const areaBookAfterInitial = await fetch('/areabook').then((r) => r.json());

    // 2. Write a script-visible cookie via document.cookie and confirm server receives it
    document.cookie = 'client=from-js; Path=/';
    const apiAfterPageWrite = await fetch('/api/cookies').then((r) => r.json());

    // 3. Update value and delete cookies via Max-Age=0 and past Expires
    const updRes = await fetch('/update');
    if (!updRes.ok) throw new Error('update failed: ' + updRes.status);

    const docAfterUpdate = parseCookies(document.cookie);
    const apiAfterUpdate = await fetch('/api/cookies').then((r) => r.json());

    // 4. Gzip-encoded root-relative JSON response still receives cookies
    const gzipReply = await fetch('/gzip-data').then((r) => r.json());

    window.__conformanceResult = {
      initialPathname,
      docAfterInitial,
      apiAfterInitial: {
        url: apiAfterInitial.url,
        cookies: parseCookies(apiAfterInitial.cookie),
      },
      areaAfterInitial: {
        url: areaAfterInitial.url,
        cookies: parseCookies(areaAfterInitial.cookie),
        scopedIsFirst: cookieNamesOrder(areaAfterInitial.cookie)[0] === 'scoped',
      },
      areaBookAfterInitial: {
        url: areaBookAfterInitial.url,
        hasScoped: 'scoped' in parseCookies(areaBookAfterInitial.cookie),
      },
      apiAfterPageWrite: {
        cookies: parseCookies(apiAfterPageWrite.cookie),
      },
      docAfterUpdate,
      apiAfterUpdate: {
        cookies: parseCookies(apiAfterUpdate.cookie),
      },
      gzipReply: {
        gzip: gzipReply.gzip,
        cookies: parseCookies(gzipReply.cookie),
      },
    };
  } catch (err) {
    window.__conformanceError = err instanceof Error ? err.message : String(err);
  }
})();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
  const url = req.url || '/';
  if (url === '/') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(pageHtml);
    return;
  }
  if (url === '/set-initial') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': [
        'sid=sess-42; Path=/; HttpOnly',
        'theme=dark; Path=/',
        'scoped=area-1; Path=/area',
        '__Secure-tok=sec1; Path=/; Secure',
        '__Host-pin=host1; Path=/; Secure',
        '__Host-bad=nope; Path=/area; Secure',
        'ss_none_bad=nope; Path=/; SameSite=None',
        'ss_none_ok=ok; Path=/; SameSite=None; Secure',
        'strict_tok=s1; Path=/; SameSite=Strict',
        'short=gone; Path=/; Max-Age=0',
      ],
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url === '/update') {
    res.writeHead(200, {
      'content-type': 'application/json',
      'set-cookie': [
        'theme=light; Path=/',
        'sid=; Path=/; Max-Age=0',
        '__Secure-tok=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
      ],
    });
    res.end(JSON.stringify({ ok: true }));
    return;
  }
  if (url === '/api/cookies' || url === '/area/sub' || url === '/areabook') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url, cookie: req.headers.cookie || '' }));
    return;
  }
  if (url === '/gzip-data') {
    const body = zlib.gzipSync(
      Buffer.from(JSON.stringify({ gzip: true, cookie: req.headers.cookie || '' })),
    );
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-encoding': 'gzip',
      'content-length': String(body.length),
    });
    res.end(body);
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
