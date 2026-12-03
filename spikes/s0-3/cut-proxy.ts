// NOTE: Local measurement tool, NOT server code. Timers are intentional.
// TCP proxy that destroys every proxied connection after CUT_AFTER_SEC, imitating a hosting
// layer that cuts each request (WebSocket) at ~300s. Clients see close code 1006.
import net from 'node:net';

const listenPort = Number(process.env.PROXY_PORT ?? 18081);
const targetPort = Number(process.env.TARGET_PORT ?? 18080);
const cutAfterMs = Number(process.env.CUT_AFTER_SEC ?? 300) * 1000;

function line(event: string, data: Record<string, unknown> = {}): void {
  process.stdout.write(`${JSON.stringify({ ts: new Date().toISOString(), event, ...data })}\n`);
}

let nextId = 0;
const server = net.createServer((client) => {
  const id = (nextId += 1);
  const upstream = net.connect(targetPort, '127.0.0.1');
  const startedAt = Date.now();
  line('proxy_conn_open', { id });
  client.pipe(upstream);
  upstream.pipe(client);
  const cut = setTimeout(() => {
    line('proxy_conn_cut', { id, after_ms: Date.now() - startedAt });
    client.destroy();
    upstream.destroy();
  }, cutAfterMs);
  const done = (): void => {
    clearTimeout(cut);
    client.destroy();
    upstream.destroy();
  };
  client.on('close', () => {
    line('proxy_conn_closed', { id, after_ms: Date.now() - startedAt });
    done();
  });
  upstream.on('close', done);
  client.on('error', () => {});
  upstream.on('error', () => {});
});

server.listen(listenPort, '127.0.0.1', () => line('proxy_listening', { listenPort, targetPort, cutAfterMs }));
