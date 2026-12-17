export const targets = Array.from({ length: 25 }, (_, i) =>
  String(20000001 + i),
);
export const collections = {
  a: targets.slice(0, 7),
  b: targets.slice(3, 14),
  unavailable: targets[0],
  intent: [true, false, true],
};
