import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { createForwarder, tailscaleProxyAddress } from './tailscale-forward.mjs';

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

test('proxy address swaps runtime proxy port to 3130', () => {
  assert.deepEqual(
    tailscaleProxyAddress({ HTTPS_PROXY: 'http://proxy.internal:8080' }),
    { host: 'proxy.internal', port: 3130 },
  );
});

test('forwarder tunnels bytes through a CONNECT proxy', async () => {
  // Echo target standing in for LLBot's OneBot WS port on the phone.
  const echo = net.createServer((s) => s.pipe(s));
  const echoPort = await listen(echo);

  // Mock CONNECT proxy standing in for the Muse Tailscale proxy.
  let connectLine = '';
  const proxy = net.createServer((s) => {
    let buf = Buffer.alloc(0);
    s.on('data', function onData(chunk) {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end === -1) return;
      s.removeListener('data', onData);
      connectLine = buf.subarray(0, buf.indexOf('\r\n')).toString();
      const [, hostPort] = connectLine.split(' ');
      const [host, port] = hostPort.split(':');
      const upstream = net.connect(Number(port), host, () => {
        s.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        const rest = buf.subarray(end + 4);
        if (rest.length) upstream.write(rest);
        s.pipe(upstream);
        upstream.pipe(s);
      });
    });
  });
  const proxyPort = await listen(proxy);

  const fwd = createForwarder({
    targetHost: '127.0.0.1',
    targetPort: echoPort,
    proxy: { host: '127.0.0.1', port: proxyPort },
  });
  const fwdPort = await listen(fwd);

  const received = await new Promise((resolve, reject) => {
    const c = net.connect(fwdPort, '127.0.0.1', () => c.write('hello-bridge'));
    c.on('data', (d) => { resolve(d.toString()); c.destroy(); });
    c.on('error', reject);
    setTimeout(() => reject(new Error('timeout')), 5000);
  });

  assert.equal(received, 'hello-bridge');
  assert.equal(connectLine, `CONNECT 127.0.0.1:${echoPort} HTTP/1.1`);
  fwd.close(); proxy.close(); echo.close();
});
