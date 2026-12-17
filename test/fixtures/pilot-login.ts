export const clock = {
  now: Date.UTC(2024, 1, 29, 12),
  advance(ms: number) {
    this.now += ms;
  },
};
export const browsers = [
  'first-local-browser',
  'second-local-browser',
] as const;
export const disabledDeployment = { ENABLE_ACCOUNTS: 'false' };
export function mockReturn(code: string, state: string) {
  return new URLSearchParams({ code, state });
}
