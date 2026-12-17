import { fork } from 'node:child_process';
import { once } from 'node:events';

type Reply = { status: number; body: unknown };
type Send = (
  width: number,
  method: string,
  endpoint: string,
  body: object,
) => Promise<Reply>;

// Opt-in sibling checkout only. Never send the DB or session environment to the renderer.
export async function exerciseBrowser(root: string, send: Send) {
  const { Path, PATH, LOCALAPPDATA, USERPROFILE, TEMP, TMP, SystemRoot } =
    process.env;
  const child = fork(
    'scripts/pilot-local-check.mjs',
    ['--collections', root, '--connected'],
    {
      cwd: '../ui',
      execArgv: [],
      env: {
        PATH: Path ?? PATH,
        LOCALAPPDATA,
        USERPROFILE,
        TEMP,
        TMP,
        SystemRoot,
        NEXT_TELEMETRY_DISABLED: '1',
        ENABLE_ACCOUNTS: 'false',
        GATEWAY_URL: 'http://127.0.0.1:1',
      },
      timeout: 220000,
    },
  );
  const completed = new Set<number>();
  child.on('message', (data: unknown) => {
    const { id, width, method, endpoint, body } = data as {
      id: number;
      width: number;
      method: string;
      endpoint: string;
      body: object;
    };
    if (
      ![390, 1440].includes(width) ||
      !Number.isSafeInteger(id) ||
      typeof endpoint !== 'string' ||
      typeof body !== 'object' ||
      !body ||
      !(
        (method === 'POST' && endpoint === '/me/collections/query') ||
        (method === 'PUT' &&
          /^\/me\/collections\/(material|publicPath)\/[a-zA-Z0-9_-]{1,128}$/.test(
            endpoint,
          ))
      )
    ) {
      child.kill();
      return;
    }
    void send(width, method, endpoint, body)
      .then((result) => {
        if (!child.connected) return;
        completed.add(width);
        child.send({ id, ...result });
      })
      .catch(() => child.kill());
  });
  const [status] = (await once(child, 'exit')) as [number | null];
  if (status !== 0 || completed.size !== 2)
    throw new Error('Connected collection rehearsal failed');
}
