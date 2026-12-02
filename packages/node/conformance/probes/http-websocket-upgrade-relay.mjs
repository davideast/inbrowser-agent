import crypto from 'node:crypto';
import http from 'node:http';

const port = Number(process.env.CONFORMANCE_PORT || 0);
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const stats = {
  upgradeUrl: '',
  selectedProtocol: '',
  pongPayload: '',
  burstReceived: [],
  binaryBytes: 0,
  binarySha256: '',
  closeCode: 0,
  closeReason: '',
  serverCloseReceived: false,
};

function encodeServerFrame(opcode, payload, fin = true) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = buf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([(fin ? 0x80 : 0) | (opcode & 0x0f), len]);
  } else if (len <= 65535) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | (opcode & 0x0f);
    header[1] = 127;
    header.writeUInt32BE(0, 2);
    header.writeUInt32BE(len, 6);
  }
  return Buffer.concat([header, buf]);
}

const pageHtml = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>websocket-upgrade-relay</title></head>
<body>
<script>
(async () => {
  try {
    const resolveUrl = (rel) => new URL(rel, location.href).href;

    async function sha256Hex(bytes) {
      const digest = await crypto.subtle.digest('SHA-256', bytes);
      return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
    }

    const wsTarget = new URL('ws?room=alpha', location.href);
    wsTarget.protocol = wsTarget.protocol.replace(/^http/, 'ws');

    const binaryOut = new Uint8Array(4096);
    for (let i = 0; i < binaryOut.length; i++) {
      binaryOut[i] = (i * 31 + 7) & 0xff;
    }
    const expectedBinarySha = await sha256Hex(binaryOut);

    const clientOutcome = await new Promise((resolve, reject) => {
      const ws = new WebSocket(wsTarget.href, ['chat.v1', 'fallback']);
      ws.binaryType = 'arraybuffer';
      const texts = [];
      let binaryReplySha = '';
      let binaryReplyLen = 0;
      let negotiatedProtocol = '';

      const timer = setTimeout(() => {
        ws.close();
        reject(new Error('WebSocket probe timed out'));
      }, 10000);

      ws.onopen = () => {
        negotiatedProtocol = ws.protocol;
        ws.send('ping-me');
      };

      ws.onmessage = async (ev) => {
        if (typeof ev.data === 'string') {
          texts.push(ev.data);
          if (ev.data === 'frag-1|frag-2|frag-3') {
            // Exercise busy-guest framing: send busy trigger followed immediately by a burst.
            ws.send('busy-start');
            ws.send('burst-0');
            ws.send('burst-1');
            ws.send('burst-2');
            ws.send('burst-3');
          } else if (ev.data === 'ack:burst-3') {
            ws.send(binaryOut);
          }
        } else if (ev.data instanceof ArrayBuffer) {
          const view = new Uint8Array(ev.data);
          binaryReplyLen = view.byteLength;
          binaryReplySha = await sha256Hex(view);
          ws.close(1000, 'bye-conformance');
        }
      };

      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error('WebSocket encountered error'));
      };

      ws.onclose = (ev) => {
        clearTimeout(timer);
        resolve({
          negotiatedProtocol,
          texts,
          binaryReplyLen,
          binaryShaMatches: binaryReplySha === expectedBinarySha,
          closeCode: ev.code,
          closeReason: ev.reason,
          wasClean: ev.wasClean,
        });
      };
    });

    let serverStats = null;
    for (let attempt = 0; attempt < 40; attempt++) {
      const current = await fetch(resolveUrl('stats')).then((r) => r.json());
      if (current.serverCloseReceived) {
        serverStats = current;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    if (!serverStats) {
      serverStats = await fetch(resolveUrl('stats')).then((r) => r.json());
    }

    window.__conformanceResult = {
      client: clientOutcome,
      server: {
        upgradeUrl: serverStats.upgradeUrl,
        selectedProtocol: serverStats.selectedProtocol,
        pongPayload: serverStats.pongPayload,
        burstReceived: serverStats.burstReceived,
        binaryBytes: serverStats.binaryBytes,
        binaryShaMatches: serverStats.binarySha256 === expectedBinarySha,
        closeCode: serverStats.closeCode,
        closeReason: serverStats.closeReason,
        serverCloseReceived: serverStats.serverCloseReceived,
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
  if (url === '/stats') {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(stats));
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.on('upgrade', (req, socket, head) => {
  stats.upgradeUrl = req.url || '';
  const key = String(req.headers['sec-websocket-key'] || '');
  const offered = String(req.headers['sec-websocket-protocol'] || '')
    .split(',')
    .map((p) => p.trim())
    .filter(Boolean);
  const selected = offered.includes('chat.v1') ? 'chat.v1' : '';
  stats.selectedProtocol = selected;

  const accept = crypto
    .createHash('sha1')
    .update(key + WS_GUID)
    .digest('base64');

  const lines = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
  ];
  if (selected) lines.push(`Sec-WebSocket-Protocol: ${selected}`);
  lines.push('', '');
  socket.write(lines.join('\r\n'));

  let pending = head && head.length ? Buffer.from(head) : Buffer.alloc(0);

  function processFrames() {
    while (pending.length >= 2) {
      const b0 = pending[0];
      const b1 = pending[1];
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let payloadLen = b1 & 0x7f;
      let offset = 2;
      if (payloadLen === 126) {
        if (pending.length < 4) return;
        payloadLen = pending.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (pending.length < 10) return;
        payloadLen = pending.readUInt32BE(6);
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (pending.length < offset + maskLen + payloadLen) return;

      const mask = masked ? pending.subarray(offset, offset + 4) : null;
      const rawPayload = pending.subarray(offset + maskLen, offset + maskLen + payloadLen);
      pending = pending.subarray(offset + maskLen + payloadLen);

      const payload = Buffer.alloc(payloadLen);
      if (mask) {
        for (let i = 0; i < payloadLen; i++) {
          payload[i] = rawPayload[i] ^ mask[i & 3];
        }
      } else {
        rawPayload.copy(payload);
      }

      if (opcode === 1) {
        const text = payload.toString('utf8');
        if (text === 'ping-me') {
          // Send a Ping followed by a 3-fragment text message.
          socket.write(encodeServerFrame(9, 'hb-42', true));
          socket.write(encodeServerFrame(1, 'frag-1|', false));
          socket.write(encodeServerFrame(0, 'frag-2|', false));
          socket.write(encodeServerFrame(0, 'frag-3', true));
        } else if (text === 'busy-start') {
          // Intentionally block the guest event loop briefly to exercise busy-guest framing.
          const until = Date.now() + 90;
          while (Date.now() < until) {
            // Busy spin.
          }
        } else if (text.startsWith('burst-')) {
          stats.burstReceived.push(text);
          socket.write(encodeServerFrame(1, `ack:${text}`, true));
        }
      } else if (opcode === 2) {
        stats.binaryBytes = payload.length;
        stats.binarySha256 = crypto.createHash('sha256').update(payload).digest('hex');
        socket.write(encodeServerFrame(2, payload, true));
      } else if (opcode === 10) {
        stats.pongPayload = payload.toString('utf8');
      } else if (opcode === 8) {
        stats.closeCode = payload.length >= 2 ? payload.readUInt16BE(0) : 1005;
        stats.closeReason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        stats.serverCloseReceived = true;
        socket.write(encodeServerFrame(8, payload, true));
        socket.end();
        return;
      }
    }
  }

  socket.on('data', (chunk) => {
    pending = pending.length ? Buffer.concat([pending, Buffer.from(chunk)]) : Buffer.from(chunk);
    processFrames();
  });
  processFrames();
});

server.listen(port, '127.0.0.1', () => {
  const addr = server.address();
  const actualPort = typeof addr === 'object' && addr ? addr.port : port;
  console.log(`READY ${actualPort}`);
});
