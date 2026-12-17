import { randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { getMetadataArgsStorage, type DataSource } from 'typeorm';
import { TrainingMaterial } from '../database/entities/catalog.entity';
import { Collections } from './collections';

function setup() {
  const ask = jest
    .fn<Promise<unknown[]>, [string, unknown[]?]>()
    .mockResolvedValue([]);
  const db = { query: ask };
  const run = (callback: (arg: typeof db) => unknown) => callback(db);
  const source = {
    transaction: (
      a: Parameters<typeof run>[0] | string,
      b: Parameters<typeof run>[0],
    ) => run(typeof a === 'string' ? b : a),
  } as unknown as DataSource;
  const call = new Collections(source);
  const active = () =>
    ask
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ epoch: '1' }])
      .mockResolvedValueOnce([{ collection_revision: 1 }])
      .mockResolvedValueOnce([]);
  return { ask, call, active };
}
const writer = { id: 'a', policyEpoch: '1' };
it('denies stale writer admission before locking profile data', async () => {
  const { call, ask, active } = setup();
  active();
  await expect(
    call.set({ ...writer, policyEpoch: '0' }, 'material', 'x', {
      saved: true,
      revision: 1,
    }),
  ).rejects.toThrow(UnauthorizedException);
  expect(ask).toHaveBeenCalledTimes(2);
});
const first = { kind: 'material', view: 'discover', page: 1 };
const path = {
  operationId: randomUUID(),
  collectionRevision: 1,
  title: 'Learning',
  items: [{ position: 0, materialId: 'm', source: 'library' }],
};
it('selects a compatible icon projection for the catalog entity', () => {
  const column = getMetadataArgsStorage().columns.find(
    (c) => c.target === TrainingMaterial && c.propertyName === 'iconKey',
  );
  expect(column?.options.query?.('m')).toBe("to_jsonb(m)->>'icon_key'");
});
it.each([
  null,
  [],
  { ...first, userId: 'b' },
  { ...first, page: 0 },
  { ...first, page: -1 },
  { ...first, page: 1.5 },
  { ...first, view: 'raw' },
  { ...first, kind: 'personal' },
  { ...first, terms: 3 },
  { ...first, terms: 'x'.repeat(251) },
  { ...first, includeSaved: 1 },
  { ...first, view: 'saved', terms: '' },
  { ...first, kind: 'publicPath', includeSaved: false },
])('rejects malformed collection queries before reading %j', async (input) => {
  const { call, ask } = setup();
  await expect(call.query('a', input)).rejects.toThrow(BadRequestException);
  expect(ask).not.toHaveBeenCalled();
});
it('handles stale and missing profiles before reading any catalog row', async () => {
  const { ask, call } = setup();
  await expect(call.query('a', first)).rejects.toThrow(NotFoundException);
  for (const patch of [{ revision: 0 }, { snapshot: 'old' }]) {
    ask.mockResolvedValueOnce([{ collection_revision: 1, snapshot: 'new' }]);
    await expect(call.query('a', { ...first, ...patch })).rejects.toThrow(
      ConflictException,
    );
  }
});
it('separates stable pages, all-term matches, saved state and public paths', async () => {
  const { ask, call } = setup();
  const rows = Array.from({ length: 9 }, (_, n) => ({
    id: String(n),
    title: n ? 'Jobs' : null,
    description: 'file systems',
    terms: 'Slurm',
    saved: n % 2 === 0,
    available: n !== 8,
    createdAt: n,
  }));
  const run = (body: object) => {
    ask
      .mockResolvedValueOnce([{ collection_revision: 1, snapshot: 'new' }])
      .mockResolvedValueOnce(
        'view' in body && body.view === 'saved' ? [...rows].reverse() : rows,
      )
      .mockResolvedValueOnce([{ material: 5 }]);
    return call.query('a', { ...first, ...body });
  };
  expect(await run({ terms: ' SLURM  file ' })).toMatchObject({
    total: 4,
    matchingBeforeExclusion: 8,
  });
  expect(await run({ includeSaved: true, page: 9 })).toMatchObject({
    page: 2,
    total: 8,
    range: [7, 8],
  });
  expect(await run({ terms: 'unrelated' })).toMatchObject({
    page: 1,
    total: 0,
    range: [0, 0],
  });
  expect((await run({ view: 'saved' })).items.map((i) => i.id)).toEqual([
    '8',
    '6',
    '4',
    '2',
    '0',
  ]);
  expect(ask).toHaveBeenCalledWith(
    expect.stringContaining('ORDER BY b.created_at DESC, m.id COLLATE "C" ASC'),
    ['a'],
  );
  expect((await run({ kind: 'publicPath' })).items).toHaveLength(3);
  await run({ kind: 'publicPath', view: 'saved' });
  expect(ask).toHaveBeenCalledWith(
    expect.stringContaining('ORDER BY b.created_at DESC, p.id ASC'),
    ['a'],
  );
});
it('fails closed on missing policy and rejects stale writes, unavailable additions and bad targets', async () => {
  const { call, active } = setup();
  expect(() => call.set(writer, 'material', '?', { saved: true })).toThrow();
  expect(() =>
    call.set(writer, 'publicPath', 'bad', { saved: false }),
  ).toThrow();
  await expect(
    call.set(writer, 'material', 'one', { saved: true, revision: 1 }),
  ).rejects.toThrow(UnauthorizedException);
  active();
  await expect(
    call.set(writer, 'material', 'one', { saved: true, revision: 0 }),
  ).rejects.toThrow(ConflictException);
  active();
  await expect(
    call.set(writer, 'material', 'one', { saved: true, revision: 1 }),
  ).rejects.toThrow(NotFoundException);
});
it.each(['publicPath', 'material'])(
  'persists only desired state changes for %s',
  async (kind) => {
    const { call, active } = setup();
    const set = (saved: boolean) =>
      call.set(writer, kind, randomUUID(), { saved, revision: 1 });
    active().mockResolvedValueOnce([{}]);
    expect(await set(true)).toMatchObject({ revision: 1 });
    active().mockResolvedValueOnce([]);
    expect(await set(false)).toMatchObject({ revision: 1 });
    active().mockResolvedValueOnce([]).mockResolvedValueOnce([{}]);
    expect(await set(true)).toMatchObject({ revision: 2 });
    active().mockResolvedValueOnce([{}]);
    expect(await set(false)).toMatchObject({ revision: 2 });
  },
);
it.each([
  { title: null },
  { title: 3 },
  { title: ' ' },
  { goal: '\0' },
  { description: 'x'.repeat(501) },
  { items: [] },
  { items: null },
  { items: [{ ...path.items[0], source: 'existing' }] },
  { items: [{ ...path.items[0], source: 'unknown' }] },
  { items: [{ ...path.items[0], position: 1 }] },
  { items: [...path.items, { ...path.items[0], position: 1 }] },
])('rejects invalid paths %j', async (patch) => {
  const { call, active } = setup();
  active();
  await expect(call.savePath(writer, { ...path, ...patch })).rejects.toThrow(
    BadRequestException,
  );
});
it('forbids stale edits, invalid operations, stale deletes and invisible paths', async () => {
  const { call, active } = setup();
  await expect(call.savePath(writer, {})).rejects.toThrow(BadRequestException);
  active().mockResolvedValueOnce([{ digest: 'other' }]);
  await expect(call.savePath(writer, path)).rejects.toThrow(ConflictException);
  active();
  await expect(call.savePath(writer, path, 'p')).rejects.toThrow(
    NotFoundException,
  );
  active()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ revision: 2 }]);
  await expect(
    call.savePath(writer, { ...path, revision: 1 }, 'p'),
  ).rejects.toThrow(ConflictException);
  active();
  await expect(call.deletePath(writer, 'p', { revision: 1 })).rejects.toThrow(
    NotFoundException,
  );
  active().mockResolvedValueOnce([{ revision: 2 }]);
  await expect(call.deletePath(writer, 'p', { revision: 1 })).rejects.toThrow(
    ConflictException,
  );
  active().mockResolvedValueOnce([{ revision: 1 }]);
  await expect(
    call.deletePath(writer, 'p', { revision: 1 }),
  ).resolves.toBeUndefined();
});
it('requires active new steps and preserves prior steps without restoring stars', async () => {
  const { call, active, ask } = setup();
  active();
  await expect(call.savePath(writer, path)).rejects.toThrow(
    BadRequestException,
  );
  active().mockResolvedValueOnce([]).mockResolvedValueOnce([{}]);
  await expect(
    call.savePath(writer, {
      ...path,
      items: [{ ...path.items[0], source: 'bookmarks' }],
    }),
  ).rejects.toThrow(ConflictException);
  active()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{}])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: 'p' }]);
  await expect(call.savePath(writer, path)).resolves.toBe('p');
  ask.mockClear();
  active()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ revision: 1, title: 'Old' }])
    .mockResolvedValueOnce([{ material_id: 'm' }]);
  await expect(
    call.savePath(
      writer,
      { revision: 1, collectionRevision: 1, operationId: randomUUID() },
      'p',
    ),
  ).resolves.toBe('p');
  expect(
    ask.mock.calls.some(([sql]) => sql.includes('INSERT INTO bookmarks')),
  ).toBe(false);
});
