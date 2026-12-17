import { simulatedForward } from './aida-denial';
it('requires four explicit allows on every request', () => {
  const send = jest.fn();
  const checks = [true, true, true, true];
  simulatedForward(checks, send);
  expect(send).toHaveBeenCalledTimes(1);
  for (let i = 0; i < 4; i++)
    for (const decision of [false, null, undefined]) {
      simulatedForward(
        checks.map((v, j) => (i === j ? decision : v)),
        send,
      );
    }
  simulatedForward([], send);
  expect(send).toHaveBeenCalledTimes(1);
});
