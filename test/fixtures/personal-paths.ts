import { collections, targets } from './collections';
export const privatePaths = Object.entries({
  a: collections.a,
  b: collections.b,
}).map(([owner, items]) => ({
  owner,
  items: [...items, targets[20]],
  title: 'a'.repeat(101),
  revision: 2,
  staleRevision: 1,
  unstarred: targets[20],
  unavailable: collections.unavailable,
}));
