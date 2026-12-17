import { once } from 'node:events';
import { request as forward, type IncomingHttpHeaders } from 'node:http';
import { createServer, request } from 'node:https';
import { execFileSync } from 'node:child_process';

const hostname = 'learning-hub.example.test';
const root = '/api/v1';
const allowed = new Set([
  'GET /me',
  'POST /auth/logout',
  'GET /auth/cilogon/login',
  'GET /auth/cilogon/callback',
  'GET /health',
]);
type Result = { status: number; headers: IncomingHttpHeaders; body: string };

function transientIdentity() {
  // One-use key pair in memory. The client trusts this certificate only.
  const pem = execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-nodes',
      '-newkey',
      'ec',
      '-pkeyopt',
      'ec_paramgen_curve:prime256v1',
      '-subj',
      '/CN=' + hostname,
      '-days',
      '1',
      '-addext',
      'subjectAltName=DNS:' + hostname,
      '-keyout',
      '-',
      '-out',
      '-',
    ],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
  const cert = pem.slice(pem.indexOf('-----BEGIN CERTIFICATE-----'));
  return { key: pem, cert };
}
export async function pilotProxy(port: number) {
  const identity = transientIdentity();
  let dropLogout = false;
  const audit: string[] = [];
  const server = createServer(identity, (req, res) => {
    const path = req.url ?? '';
    const verb = req.method ?? '';
    const key = verb + ' ' + path.split('?')[0]?.slice(root.length);
    if (!path.startsWith(root) || !allowed.has(key)) {
      res.writeHead(404).end();
      return;
    }
    audit.push(key);
    if (dropLogout && key === 'POST /auth/logout') {
      dropLogout = false;
      res.writeHead(503, { 'cache-control': 'no-store' }).end();
      return;
    }
    const next = forward(
      {
        host: '127.0.0.1',
        port,
        path,
        method: verb,
        headers: req.headers,
        agent: false,
      },
      (upstream) => {
        res.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.pipe(res);
      },
    );
    next.on('error', () => res.writeHead(502).end());
    req.pipe(next);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string')
    throw new Error('Missing local port');
  return {
    audit,
    send: clientFor(address.port, identity.cert),
    failLogout: () => {
      dropLogout = true;
    },
    close: async () => {
      server.close();
      await once(server, 'close');
    },
  };
}
function clientFor(proxyPort: number, cert: string) {
  return function send(
    path: string,
    headers: Record<string, string> = {},
    method = 'GET',
  ) {
    return new Promise<Result>((resolve, reject) => {
      const client = request(
        {
          host: '127.0.0.1',
          servername: hostname,
          port: proxyPort,
          ca: cert,
          agent: false,
          method,
          path: root + path,
          headers: { host: hostname, ...headers },
        },
        (response) => {
          let body = '';
          response.setEncoding('utf8');
          response.on('data', (chunk: string) => {
            body += chunk;
          });
          response.on('end', () =>
            resolve({
              status: response.statusCode ?? 0,
              headers: response.headers,
              body,
            }),
          );
          response.on('error', reject);
        },
      );
      client.on('error', reject);
      client.end();
    });
  };
}
