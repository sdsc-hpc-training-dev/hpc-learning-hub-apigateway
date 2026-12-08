import { spawn } from 'node:child_process';
import { resolve } from 'node:path';

// Use the existing HTTP test stack instead of Newman's vulnerable sandbox.
const child = spawn(
  process.execPath,
  [
    resolve('node_modules/jest/bin/jest.js'),
    '--config',
    'test/jest-e2e.json',
    '--runInBand',
    '--runTestsByPath',
    'test/public-api.e2e-spec.ts',
    ...process.argv.slice(2),
  ],
  {
    stdio: 'inherit',
    env: {
      ...process.env,
      API_CONTRACT_TESTS: '1',
      ENABLE_ACCOUNTS: 'false',
      ENABLE_PRIVATE_FEATURES: 'false',
    },
  },
);
child.once('error', () => {
  console.error('Could not start the public API tests.');
  process.exitCode = 1;
});
child.once('exit', (code) => {
  process.exitCode = code ?? 1;
});
