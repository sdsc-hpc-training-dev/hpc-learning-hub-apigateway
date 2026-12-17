import {
  BadRequestException,
  ConflictException,
  NotFoundException,
  Injectable,
} from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { DataSource } from 'typeorm';
import { isUUID } from 'class-validator';
import { createHash } from 'node:crypto';
import { requireAdmittedEpoch } from '../auth/pilot/institution-policy';
import { bodyFields } from './learner-profile.controller';

type Kind = 'material' | 'publicPath';
type Owner = { collection_revision: number };
type Item = {
  id: string;
  title: string | null;
  description: string | null;
  iconKey: string | null;
  saved: boolean;
  available: boolean;
  createdAt: Date | null;
  terms: string;
};
const code = /^[A-Za-z0-9_-]{1,128}$/;
function kindOf(value: unknown): Kind {
  if (value !== 'material' && value !== 'publicPath')
    throw new BadRequestException();
  return value;
}
function requireRevision(value: unknown) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    throw new BadRequestException();
  return value;
}
type Writer = { id: string; policyEpoch?: string };
async function lock(db: EntityManager, writer: Writer) {
  const owner = writer.id;
  await requireAdmittedEpoch(db, writer.policyEpoch);
  const [profile]: Owner[] = await db.query(
    'SELECT collection_revision FROM public.learner_profiles WHERE user_id=$1 FOR UPDATE',
    [owner],
  );
  if (!profile) throw new NotFoundException();
  // Serialize eligibility and FK checks against the ingestion promotion transaction.
  await db.query('SELECT pg_advisory_xact_lock_shared(713318392101)');
  return profile.collection_revision;
}
async function bump(db: EntityManager, owner: string) {
  await db.query(
    'UPDATE public.learner_profiles SET collection_revision=collection_revision+1 WHERE user_id=$1',
    [owner],
  );
}
// Called only under the owner's profile lock. A stalled or rewound clock
// must not put a later save behind an earlier one. A path batch shares a time.
function nextSaveTime(table: 'bookmarks' | 'public_path_saves') {
  return `SELECT greatest(clock_timestamp(), max(created_at) + interval '1 microsecond') AS saved_at
          FROM public.${table} WHERE user_id=$1`;
}
async function counts(db: EntityManager, owner: string) {
  const [row]: { personal: number; material: number; publicPath: number }[] =
    await db.query(
      `SELECT
 (SELECT count(*)::int FROM public.bookmarks WHERE user_id=$1) AS material,
 (SELECT count(*)::int FROM public.public_path_saves WHERE user_id=$1) AS "publicPath",
 (SELECT count(*)::int FROM public.personal_learning_paths WHERE owner_user_id=$1) AS personal`,
      [owner],
    );
  return row!;
}
const materialRows = `SELECT m.id,m.title,m.description,to_jsonb(m)->>'icon_key' AS "iconKey",
 b.created_at AS "createdAt", b.id IS NOT NULL AS saved,s.status='ACTIVE' AS available,
 concat_ws(' ',
 (SELECT string_agg(t.name,' ') FROM material_topics r JOIN topics t ON t.id=r.topic_id WHERE r.material_id=m.id),
 (SELECT string_agg(t.name,' ') FROM material_tools r JOIN tools t ON t.id=r.tool_id WHERE r.material_id=m.id),
 (SELECT string_agg(t.name,' ') FROM material_systems r JOIN systems t ON t.id=r.system_id WHERE r.material_id=m.id),
 (SELECT string_agg(t.name,' ') FROM event_materials e JOIN event_series_editions r ON r.event_edition_id=e.event_edition_id
 JOIN event_series t ON t.id=r.event_series_id WHERE e.material_id=m.id)) AS terms
 FROM public.training_materials m JOIN public.catalog_snapshots s ON s.id=m.snapshot_id
 LEFT JOIN public.bookmarks b ON b.material_id=m.id AND b.user_id=$1
 WHERE s.status='ACTIVE' OR b.id IS NOT NULL`;
const publicRows = `SELECT p.id,CASE WHEN p.is_published THEN p.title END AS title,
 CASE WHEN p.is_published THEN p.description END AS description,
 b.created_at AS "createdAt",b.path_id IS NOT NULL AS saved,p.is_published AS available,
 '' AS terms,NULL AS "iconKey" FROM public.curated_learning_paths p
 LEFT JOIN public.public_path_saves b ON b.path_id=p.id AND b.user_id=$1
 WHERE p.is_published OR b.path_id IS NOT NULL`;

function filters(raw: unknown) {
  const input = bodyFields(raw, [
    'kind',
    'view',
    'page',
    'snapshot',
    'revision',
    'terms',
    'includeSaved',
  ]);
  const kind = kindOf(input.kind);
  const saved = input.view === 'saved';
  if (!saved && input.view !== 'discover') throw new BadRequestException();
  const page = requireRevision(input.page);
  if (
    !page ||
    ((saved || kind === 'publicPath') &&
      (input.terms !== undefined || input.includeSaved !== undefined))
  )
    throw new BadRequestException();
  const terms = input.terms === undefined ? '' : input.terms;
  if (
    typeof terms !== 'string' ||
    [...terms].length > 250 ||
    (input.includeSaved !== undefined &&
      typeof input.includeSaved !== 'boolean')
  )
    throw new BadRequestException();
  const words = terms.toLowerCase().trim().split(/\s+/);
  return { input, kind, saved, page, words };
}
function pathFields(
  input: Record<string, unknown>,
  old?: { title: string; description: string | null; goal: string | null },
) {
  const field = (v: unknown, limit: number) => {
    if (v === null || v === undefined) return null;
    if (
      typeof v !== 'string' ||
      Array.from(v.trim()).length > limit ||
      v.includes('\0')
    )
      throw new BadRequestException();
    return v.trim() || null;
  };
  const title =
    old && input.title === undefined ? old.title : field(input.title, 100);
  if (!title) throw new BadRequestException();
  const description =
    old && input.description === undefined
      ? old.description
      : field(input.description, 500);
  const goal =
    old && input.goal === undefined ? old.goal : field(input.goal, 250);

  return { title, description, goal };
}
async function validateItems(
  db: EntityManager,
  owner: string,
  id: string | undefined,
  old: boolean,
  raw: unknown,
) {
  const previous: { material_id: string }[] = id
    ? await db.query(
        'SELECT material_id FROM personal_path_items WHERE path_id=$1 ORDER BY position',
        [id],
      )
    : [];
  const prior = new Set(previous.map((v) => v.material_id));
  const items =
    old && raw === undefined
      ? previous.map(({ material_id }, position) => ({
          materialId: material_id,
          position,
          source: 'existing',
        }))
      : raw;
  if (!Array.isArray(items) || !items.length || items.length > 1000)
    throw new BadRequestException();
  const newIds: string[] = [],
    fromSaved: string[] = [];
  const ids = items.map((item: unknown, i) => {
    const { materialId, position, source } = bodyFields(item, [
      'materialId',
      'position',
      'source',
    ]);
    if (
      typeof materialId !== 'string' ||
      !code.test(materialId) ||
      position !== i ||
      !['existing', 'bookmarks', 'library'].includes(String(source)) ||
      typeof source !== 'string'
    )
      throw new BadRequestException();
    if (!prior.has(materialId)) {
      if (source === 'existing') throw new BadRequestException();
      newIds.push(materialId);
      if (source === 'bookmarks') fromSaved.push(materialId);
    }
    return materialId;
  });
  if (new Set(ids).size !== ids.length) throw new BadRequestException();
  if (newIds.length) {
    const active: unknown[] = await db.query(
      "SELECT m.id FROM training_materials m JOIN catalog_snapshots s ON s.id=m.snapshot_id WHERE m.id=ANY($1::text[]) AND s.status='ACTIVE'",
      [newIds],
    );
    if (active.length !== newIds.length) throw new BadRequestException();
    const verified: unknown[] = await db.query(
      'SELECT material_id FROM bookmarks WHERE user_id=$1 AND material_id=ANY($2::text[])',
      [owner, fromSaved],
    );
    if (verified.length !== fromSaved.length) throw new ConflictException();
    await db.query(
      `INSERT INTO bookmarks(user_id,material_id,created_at)
       SELECT $1,t,saved_at FROM unnest($2::text[]) t CROSS JOIN (${nextSaveTime('bookmarks')}) batch
       ON CONFLICT (user_id,material_id) DO NOTHING`,
      [owner, newIds],
    );
  }

  return ids;
}
@Injectable()
export class Collections {
  constructor(private readonly source: DataSource) {}
  async query(owner: string, raw: unknown) {
    const { input, kind, saved, page, words } = filters(raw);
    return this.source.transaction('REPEATABLE READ', async (db) => {
      const [profile]: (Owner & { snapshot: string | null })[] = await db.query(
        `SELECT collection_revision,(SELECT id FROM public.catalog_snapshots WHERE status='ACTIVE') AS snapshot
 FROM public.learner_profiles WHERE user_id=$1`,
        [owner],
      );
      if (!profile) throw new NotFoundException();
      const { snapshot, collection_revision: revision } = profile;
      if (
        (input.snapshot !== undefined && input.snapshot !== snapshot) ||
        (input.revision !== undefined && input.revision !== revision)
      )
        throw new ConflictException();
      // Order before the driver converts PostgreSQL microseconds to JS milliseconds.
      const [sql, target] =
        kind === 'material'
          ? [materialRows, 'm.id COLLATE "C"']
          : [publicRows, 'p.id'];
      const rows: Item[] = await db.query(
        saved ? `${sql} ORDER BY b.created_at DESC, ${target} ASC` : sql,
        [owner],
      );
      const matches = rows.filter((row) => {
        if (saved) return row.saved;
        const haystack = [row.title, row.description, row.terms]
          .join(' ')
          .toLowerCase();
        return row.available && words.every((word) => haystack.includes(word));
      });
      const results = matches.filter(
        (i) => saved || input.includeSaved || !i.saved,
      );
      if (!saved)
        results.sort(
          (a, b) =>
            (a.title ?? '').localeCompare(b.title ?? '', 'en') ||
            a.id.localeCompare(b.id, 'en'),
        );
      const size = kind === 'publicPath' && !saved ? 3 : 6;
      const active = Math.min(
        page,
        Math.max(1, Math.ceil(results.length / size)),
      );
      const start = (active - 1) * size;
      const items = results
        .slice(start, start + size)
        .map(
          ({
            id,
            title,
            description,
            available,
            saved,
            createdAt,
            iconKey,
          }) => ({
            id,
            title,
            description,
            available,
            saved,
            createdAt,
            iconKey,
          }),
        );
      return {
        items,
        page: active,
        range: [items.length ? start + 1 : 0, start + items.length],
        total: results.length,
        matchingBeforeExclusion: matches.length,
        counts: await counts(db, owner),
        snapshot,
        revision,
      };
    });
  }
  set(writer: Writer, kindValue: string, id: string, raw: unknown) {
    const owner = writer.id;
    const kind = kindOf(kindValue);
    const { saved, revision } = bodyFields(raw, ['saved', 'revision']);
    if (
      typeof saved !== 'boolean' ||
      !(kind === 'material' ? code.test(id) : isUUID(id))
    )
      throw new BadRequestException();
    requireRevision(revision);
    return this.source.transaction(async (db) => {
      const current = await lock(db, writer);
      const [table, key] =
        kind === 'material'
          ? (['bookmarks', 'material_id'] as const)
          : (['public_path_saves', 'path_id'] as const);
      const exists: unknown[] = await db.query(
        `SELECT 1 FROM public.${table} WHERE user_id=$1 AND ${key}=$2`,
        [owner, id],
      );
      const changed = saved !== !!exists.length;
      if (changed) {
        if (revision !== current) throw new ConflictException();
        if (saved) {
          const available: unknown[] = await db.query(
            kind === 'material'
              ? "SELECT 1 FROM training_materials m JOIN catalog_snapshots s ON s.id=m.snapshot_id WHERE m.id=$1 AND s.status='ACTIVE'"
              : 'SELECT 1 FROM curated_learning_paths WHERE id=$1 AND is_published',
            [id],
          );
          if (!available.length) throw new NotFoundException();
          await db.query(
            `INSERT INTO public.${table}(user_id,${key},created_at)
             SELECT $1,$2,saved_at FROM (${nextSaveTime(table)}) stamp`,
            [owner, id],
          );
        } else
          await db.query(
            `DELETE FROM public.${table} WHERE user_id=$1 AND ${key}=$2`,
            [owner, id],
          );
        await bump(db, owner);
      }
      return {
        id,
        saved,
        revision: current + Number(changed),
        counts: await counts(db, owner),
      };
    });
  }
  async savePath(writer: Writer, raw: unknown, id?: string) {
    const owner = writer.id;
    const input = bodyFields(raw, [
      'operationId',
      'collectionRevision',
      'title',
      'description',
      'goal',
      'items',
      ...(id ? ['revision'] : []),
    ]);
    const operation = input.operationId;
    if (typeof operation !== 'string' || !isUUID(operation))
      throw new BadRequestException();
    const digest = createHash('sha256')
      .update(JSON.stringify([id, input]))
      .digest('hex');
    return this.source.transaction(async (db) => {
      const current = await lock(db, writer);
      const [op]: { digest: string; path_id: string }[] = await db.query(
        'SELECT path_id,digest FROM path_operations WHERE user_id=$1 AND operation_id=$2',
        [owner, operation],
      );
      if (op) {
        if (op.digest !== digest) throw new ConflictException();
        return op.path_id;
      }
      const [old]: {
        revision: number;
        title: string;
        description: string | null;
        goal: string | null;
      }[] = id
        ? await db.query(
            'SELECT title,description,goal,revision FROM personal_learning_paths WHERE id=$1 AND owner_user_id=$2 FOR UPDATE',
            [id, owner],
          )
        : [];
      if (id && !old) throw new NotFoundException();
      if (
        current !== requireRevision(input.collectionRevision) ||
        (old && old.revision !== requireRevision(input.revision))
      )
        throw new ConflictException();
      const { title, goal, description } = pathFields(input, old);
      const ids = await validateItems(
        db,
        owner,
        id,
        old !== undefined,
        input.items,
      );
      let pathId = id;
      if (!pathId) {
        const rows: { id: string }[] = await db.query(
          'INSERT INTO personal_learning_paths(owner_user_id,title,description,goal) VALUES($1,$2,$3,$4) RETURNING id',
          [owner, title, description, goal],
        );
        pathId = rows[0]!.id;
      } else {
        await db.query(
          'UPDATE personal_learning_paths SET title=$2,description=$3,goal=$4,revision=revision+1,updated_at=clock_timestamp() WHERE id=$1',
          [pathId, title, description, goal],
        );
        await db.query('DELETE FROM personal_path_items WHERE path_id=$1', [
          pathId,
        ]);
      }
      await db.query(
        'INSERT INTO personal_path_items(path_id,material_id,position) SELECT $1,t,ord-1 FROM unnest($2::text[]) WITH ORDINALITY AS m(t,ord)',
        [pathId, ids],
      );
      await db.query(
        'INSERT INTO path_operations(user_id,operation_id,digest,path_id) VALUES($1,$2,$3,$4)',
        [owner, operation, digest, pathId],
      );
      await bump(db, owner);
      return pathId;
    });
  }
  async deletePath(writer: Writer, id: string, raw: unknown) {
    const owner = writer.id;
    const input = bodyFields(raw, ['revision']);
    await this.source.transaction(async (db) => {
      await lock(db, writer);
      const [old]: { revision: number }[] = await db.query(
        'SELECT revision FROM personal_learning_paths WHERE owner_user_id=$1 AND id=$2 FOR UPDATE',
        [owner, id],
      );
      if (!old) throw new NotFoundException();
      if (old.revision !== requireRevision(input.revision))
        throw new ConflictException();
      await db.query(
        'DELETE FROM personal_learning_paths WHERE owner_user_id=$1 AND id=$2',
        [owner, id],
      );
      await bump(db, owner);
    });
  }
}
