// One Vitest suite on one machine and on four: Effect's own, a run each on effect-ci 0.1.333 (2026-12-23), image already
// built, nothing reused. Seconds after CI began, from the runs' profiles; `vitest` is the command itself.
export const files = 982, tests = 23003, max = 360
export const one = { seconds: 361, dollars: "3.2¢", machines: [{ name: "machine 1", tests, from: 2.7, vitest: [7, 350.8], to: 359.7 }] }
export const four = { seconds: 116, dollars: "3.6¢", machines: [
  { name: "machine 1", tests: 6143, from: 2.9, vitest: [7.9, 110.5], to: 113.1 }, { name: "machine 2", tests: 5742, from: 2.9, vitest: [7.5, 111.7], to: 114.3 },
  { name: "machine 3", tests: 5562, from: 2.9, vitest: [12.1, 103.4], to: 106.1 }, { name: "machine 4", tests: 5556, from: 2.9, vitest: [7.5, 92.9], to: 95.9 },
] }
if (four.machines.reduce((sum, { tests }) => sum + tests, 0) !== tests) throw new Error("split.ts: the four machines don't run the whole suite")
export const worked = (side: typeof one) => side.machines.reduce((sum, { from, to }) => sum + to - from, 0)
