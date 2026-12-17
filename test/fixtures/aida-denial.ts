export function simulatedForward(
  checks: readonly unknown[],
  record: () => void,
) {
  if (checks.length === 4 && [0, 1, 2, 3].every((i) => checks.at(i) === true))
    record();
}
