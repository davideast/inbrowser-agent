import { expect, test } from '@playwright/test';
import { startHarnessServer } from './fixtures/harness-server.js';

test('rejects subframe/cross-origin hello and bind_port hijacks (no allowEval escalation) and forged escalated acks', async ({
  page,
}) => {
  // The preloaded frame embeds a cross-origin attacker subframe (hostOrigin reused as a distinct origin).
  const harness = await startHarnessServer({
    hostRoutes: {
      '/attacker': (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(`<script>
          window.addEventListener('message', (ev) => {
            if (ev.data !== 'attack') return;
            let acked = false;
            const ch = new MessageChannel();
            ch.port1.onmessage = (m) => {
              if (m.data && m.data.kind === 'hello_ack') {
                acked = true;
                ch.port1.postMessage({ channel: '@inbrowser/driver:v1', kind: 'rpc_request', protocolVersion: 1, id: 1, method: 'eval', params: { expression: 'window.__pwned = true' } });
              }
            };
            parent.postMessage({ channel: '@inbrowser/driver:v1', kind: 'hello', protocolVersion: 1, allowEval: true }, '*', [ch.port2]);
            const ch2 = new MessageChannel();
            parent.postMessage({ channel: '@inbrowser/driver:v1', kind: 'bind_port', protocolVersion: 1 }, '*', [ch2.port2]);
            setTimeout(() => top.postMessage({ attackAcked: acked }, '*'), 200);
          });
        </script>`);
      },
    },
  });
  try {
    await page.goto(`${harness.hostOrigin}/host`);
    const outcome = await page.evaluate(
      async ({ frameOrigin, hostOrigin }) => {
        const { connectIframe, connectPort, DriverError, DRIVER_CHANNEL, PROTOCOL_VERSION } =
          await import('@inbrowser/driver');
        const iframe = document.createElement('iframe');
        iframe.src = `${frameOrigin}/frame`;
        document.getElementById('workspace')!.appendChild(iframe);
        // allowEval:true here just to inject the attacker sub-iframe and probe __pwned;
        // driver is then still bound to legit port so this also proves hijack didn't steal.
        const driver = await connectIframe(iframe, { allowEval: true });
        const snap = await driver.observe();
        await driver.eval({
          expression: `(() => new Promise(r => { const f = document.createElement('iframe'); f.onload = () => r('loaded'); f.src = '${hostOrigin}/attacker'; document.body.appendChild(f); }))()`,
        });
        const attackDone = new Promise<boolean>((resolve) => {
          const onMsg = (ev: MessageEvent) => {
            if (ev.data && typeof ev.data.attackAcked === 'boolean') {
              window.removeEventListener('message', onMsg);
              resolve(ev.data.attackAcked);
            }
          };
          window.addEventListener('message', onMsg);
        });
        iframe.contentWindow!.frames[0]!.postMessage('attack', hostOrigin);
        const attackAcked = await attackDone;
        // Original driver must still function and __pwned not set.
        const pwned = await driver.eval({ expression: 'String(window.__pwned)' });
        const snap2 = await driver.observe();
        driver.dispose();

        // Forged ack escalating allowEval:true when false requested is rejected at handshake.
        const fakeCh = new MessageChannel();
        fakeCh.port2.onmessage = () => {
          fakeCh.port2.postMessage({
            channel: DRIVER_CHANNEL,
            kind: 'hello_ack',
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {
              protocolVersion: PROTOCOL_VERSION,
              allowEval: true,
              captureModes: ['silent'],
              trustedInput: false,
            },
          });
        };
        let forgedCode = '';
        try {
          await connectPort(fakeCh.port1);
        } catch (err) {
          forgedCode = err instanceof DriverError ? err.code : 'other';
        }
        fakeCh.port2.close();

        return { attackAcked, pwned: pwned.value, revOk: snap2.rev > snap.rev, forgedCode };
      },
      { frameOrigin: harness.frameOrigin, hostOrigin: harness.hostOrigin },
    );

    expect(outcome).toEqual({
      attackAcked: false,
      pwned: 'undefined',
      revOk: true,
      forgedCode: 'DRIVER_PROTOCOL',
    });
  } finally {
    await harness.close();
  }
});
