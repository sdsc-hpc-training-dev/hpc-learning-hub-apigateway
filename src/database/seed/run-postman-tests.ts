import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

const publicFolders = [
  'System Endpoints',
  'Materials',
  'Material Metadata',
  'Learning Paths',
  'Event Series',
  'Event Editions',
];
const baseUrl = process.env.POSTMAN_BASE_URL ?? 'http://localhost:3000/api/v1';

// The separate account suite exercises session persistence; Newman does not
// need database credentials or privileged account fixtures.
const child = spawn(
  process.execPath,
  [
    resolve('node_modules/newman/bin/newman.js'),
    'run',
    'postman/local-testing.postman_collection.json',
    ...publicFolders.flatMap((folder) => ['--folder', folder]),
    '--env-var',
    `baseURL=${baseUrl}`,
    ...process.argv.slice(2),
  ],
  { stdio: 'inherit' },
);
child.once('error', () => {
  console.error('Could not start Newman.');
  process.exitCode = 1;
});
child.once('exit', (code) => {
  process.exitCode = code ?? 1;
});
