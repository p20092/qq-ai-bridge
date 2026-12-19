// Local TCP forwarder: 127.0.0.1:LISTEN_PORT -> (Muse Tailscale proxy, CONNECT)
// -> TARGET_HOST:TARGET_PORT on the user's tailnet (the phone running LLBot).
// The bridge keeps dialing plain ws://127.0.0.1:<LISTEN_PORT>/ unchanged;
// ordinary networking on this VM cannot reach tailnet addresses directly,
// only the runtime proxy with its port swapped to 3130 can.
import net from 'node:net';

export function tailscaleProxyAddress(env = process.env) {
  const raw = env.HTTPS_PROXY || env.https_proxy || '';
  if (!raw) throw new Error('HTTPS_PROXY is not set; cannot locate the runtime proxy');
  const u = new URL(raw);
  return { host: u.hostname, port: 3130 };
}

export function createForwarder({ targetHost, targetPort = 3001, proxy }) {
  return net.createServer((client) => {
    const upstream = net.connect(proxy.port, proxy.host, () => {
      upstream.write(
        `CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n\r\n`,
      );
    });
    let header = Buffer.alloc(0);
    let established = false;
    upstream.on('data', (chunk) => {
      if (established) return; // pipe() handles the rest
      header = Buffer.concat([header, chunk]);
      const end = header.indexOf('\r\n\r\n');
      if (end === -1) return;
      const status = header.subarray(0, header.indexOf('\r\n')).toString();
      if (!/^HTTP\/1\.[01] 200/.test(status)) {
        console.error('[forward] CONNECT refused:', status);
        client.destroy();
        upstream.destroy();
        return;
      }
      established = true;
      const rest = header.subarray(end + 4);
      if (rest.length) client.write(rest);
      upstream.pipe(client);
      client.pipe(upstream);
      console.log(`[forward] tunnel open -> ${targetHost}:${targetPort}`);
    });
    const bail = (where) => (err) => {
      if (err) console.error(`[forward] ${where} error:`, err.message);
      client.destroy();
      upstream.destroy();
    };
    client.on('error', bail('client'));
    upstream.on('error', bail('upstream'));
    client.on('close', () => upstream.destroy());
    upstream.on('close', () => client.destroy());
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const targetHost = process.env.TARGET_HOST;
  if (!targetHost) {
    console.error('TARGET_HOST (phone tailnet IP or MagicDNS name) is required');
    process.exit(2);
  }
  const listenPort = Number(process.env.LISTEN_PORT || 3002);
  const targetPort = Number(process.env.TARGET_PORT || 3001);
  const proxy = tailscaleProxyAddress();
  createForwarder({ targetHost, targetPort, proxy }).listen(listenPort, '127.0.0.1', () => {
    console.log(`[forward] 127.0.0.1:${listenPort} -> ${targetHost}:${targetPort} via tailscale proxy`);
  });
}
