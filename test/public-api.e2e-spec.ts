import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { HttpExceptionFilter } from '../src/common/filters/http-exception-filter';

interface Contract {
  source: string;
  path: string | (() => string);
  status: number;
  check: (body: unknown) => void;
}
interface CollectionFolder {
  name: string;
  item: { name: string; request: { method: string } }[];
}
const folders = [
  'System Endpoints',
  'Materials',
  'Material Metadata',
  'Learning Paths',
  'Event Series',
  'Event Editions',
];
const materialKeys = [
  'id',
  'title',
  'description',
  'eventEditions',
  'topics',
  'tools',
  'systems',
  'instructors',
  'resources',
];
const eventKeys = [
  'id',
  'title',
  'description',
  'startAt',
  'endAt',
  'format',
  'location',
];
let learningPathId: string;
let eventSeriesId: string;
let eventEditionId: string;

function record(value: unknown): Record<string, unknown> {
  expect(value).not.toBeNull();
  expect(typeof value).toBe('object');
  expect(Array.isArray(value)).toBe(false);
  return value as Record<string, unknown>;
}
function rows(value: unknown): unknown[] {
  expect(Array.isArray(value)).toBe(true);
  return value as unknown[];
}
function keys(value: unknown, expected: string[]): Record<string, unknown> {
  const body = record(value);
  expect(Object.keys(body)).toEqual(expect.arrayContaining(expected));
  return body;
}
function list(expected: string[], saveId?: (id: string) => void) {
  return (value: unknown) => {
    const items = rows(value);
    items.forEach((item) => keys(item, expected));
    if (saveId) {
      expect(items.length).toBeGreaterThan(0);
      const id = record(items[0]).id;
      expect(typeof id).toBe('string');
      saveId(id as string);
    }
  };
}
function detail(expected: string[], id: () => string) {
  return (value: unknown) => {
    expect(id()).toBeTruthy();
    expect(keys(value, expected).id).toBe(id());
  };
}
function error(status: number, path: string, message?: string) {
  return (value: unknown) => {
    const body = keys(value, [
      'statusCode',
      'error',
      'timestamp',
      'message',
      'path',
    ]);
    expect(body.statusCode).toBe(status);
    expect(body.error).toBe(status === 400 ? 'Bad Request' : 'Not Found');
    expect(body.path).toEqual(expect.stringContaining(path));
    if (message) expect(JSON.stringify(body.message)).toContain(message);
  };
}
function materialDetail(value: unknown) {
  const body = keys(value, materialKeys);
  expect(body.id).toBe('20000524');
  [
    body.eventEditions,
    body.topics,
    body.tools,
    body.systems,
    body.instructors,
    body.resources,
  ].forEach(rows);
}
function materialsPage(value: unknown) {
  const body = record(value);
  expect(Object.keys(body).sort()).toEqual([
    'items',
    'page',
    'pageSize',
    'rankingVersion',
    'sort',
    'total',
    'totalPages',
  ]);
  expect(['recommended', 'title']).toContain(body.sort);
  expect(body.rankingVersion).toBe('recommended-v1');
  const bounds: [unknown, number][] = [
    [body.page, 1],
    [body.pageSize, 1],
    [body.total, 0],
    [body.totalPages, 0],
  ];
  for (const [value, minimum] of bounds) {
    expect(typeof value).toBe('number');
    expect(value).toBeGreaterThanOrEqual(minimum);
  }
  list(materialKeys)(body.items);
}
function paginatedMaterials(value: unknown) {
  const body = record(value);
  expect(body.page).toBe(1);
  expect(body.pageSize).toBe(5);
  const items = rows(body.items);
  expect(items.length).toBeLessThanOrEqual(5);
  expect(body.total).toBeGreaterThanOrEqual(items.length);
  expect(body.totalPages).toBe(Math.ceil(Number(body.total) / 5));
}
function learningPath(value: unknown) {
  const body = keys(value, [
    'id',
    'title',
    'description',
    'audience',
    'prerequisites',
    'estimatedScope',
    'items',
  ]);
  rows(body.items).forEach((item) => {
    keys(keys(item, ['position', 'material']).material, [
      'id',
      'title',
      'description',
    ]);
  });
}

const systemContracts: Contract[] = [
  {
    source: 'System Endpoints/Health',
    path: '/health',
    status: 200,
    check: (body) => expect(body).toEqual({ status: 'ok' }),
  },
  {
    source: 'System Endpoints/Nonexistent Endpoint',
    path: '/this-is-a-fake-endpoint',
    status: 404,
    check: error(404, '/this-is-a-fake-endpoint'),
  },
];
const materialContracts: Contract[] = [
  {
    source: 'Materials/Materials List',
    path: '/materials',
    status: 200,
    check: materialsPage,
  },
  {
    source: 'Materials/Materials Query (pagination)',
    path: '/materials?page=1&pageSize=5',
    status: 200,
    check: paginatedMaterials,
  },
  {
    source: 'Materials/Materials Detail',
    path: '/materials/20000524',
    status: 200,
    check: materialDetail,
  },
  {
    source: 'Materials/Material Resources',
    path: '/materials/20000524/resources',
    status: 200,
    check: list(['id', 'title', 'type', 'url', 'verificationStatus']),
  },
  {
    source: 'Materials/Material Query 400 (invalid page)',
    path: '/materials?page=0',
    status: 400,
    check: error(400, '/materials', 'page'),
  },
  {
    source: 'Materials/Material 404',
    path: "/materials/this-material-doesn't%20exist",
    status: 404,
    check: error(404, '/materials/', 'Material'),
  },
];
const metadataContracts: Contract[] = ['Tools', 'Topics', 'Systems'].map(
  (name) => ({
    source: `Material Metadata/${name} List`,
    path: `/${name.toLowerCase()}`,
    status: 200,
    check: list(['id', 'name']),
  }),
);
const pathContracts: Contract[] = [
  {
    source: 'Learning Paths/Learning Paths List',
    path: '/learning-paths',
    status: 200,
    check: (body) => {
      list(['id'], (id) => {
        learningPathId = id;
      })(body);
      rows(body).forEach(learningPath);
    },
  },
  {
    source: 'Learning Paths/Learning Path Detail',
    path: () => `/learning-paths/${learningPathId}`,
    status: 200,
    check: (body) => {
      detail(['id'], () => learningPathId)(body);
      learningPath(body);
    },
  },
  {
    source: 'Learning Paths/Learning Path 404',
    path: '/learning-paths/00000000-0000-0000-0000-000000000000',
    status: 404,
    check: error(404, '/learning-paths/'),
  },
];
const eventContracts: Contract[] = [
  {
    source: 'Event Series/Series List',
    path: '/event-series',
    status: 200,
    check: list(['id', 'name'], (id) => {
      eventSeriesId = id;
    }),
  },
  {
    source: 'Event Series/Series Detail',
    path: () => `/event-series/${eventSeriesId}`,
    status: 200,
    check: detail(['id', 'name'], () => eventSeriesId),
  },
  {
    source: 'Event Series/Series 404',
    path: '/event-series/not-a-real-series',
    status: 404,
    check: error(404, '/event-series/'),
  },
  {
    source: 'Event Editions/Events List',
    path: '/event-editions',
    status: 200,
    check: list(eventKeys, (id) => {
      eventEditionId = id;
    }),
  },
  {
    source: 'Event Editions/Event Detail',
    path: () => `/event-editions/${eventEditionId}`,
    status: 200,
    check: detail(eventKeys, () => eventEditionId),
  },
  {
    source: 'Event Editions/Event 404',
    path: '/event-editions/not-a-real-event',
    status: 404,
    check: error(404, '/event-editions/'),
  },
];
const contracts = [
  ...systemContracts,
  ...materialContracts,
  ...metadataContracts,
  ...pathContracts,
  ...eventContracts,
];

it('covers the unchanged 20 public Postman requests and detects collection drift', () => {
  const collection = JSON.parse(
    readFileSync(
      resolve('postman/local-testing.postman_collection.json'),
      'utf8',
    ),
  ) as { item: CollectionFolder[] };
  const selected = collection.item.filter((folder) =>
    folders.includes(folder.name),
  );
  expect(
    createHash('sha256').update(JSON.stringify(selected)).digest('hex'),
  ).toBe('b2fbf638a699900629fffe09ed2d972b1652d2c8b0bbf5999f52f9c2e7c8e8ab');
  const requests = selected.flatMap((folder) =>
    folder.item.map((item) => {
      expect(item.request.method).toBe('GET');
      return `${folder.name}/${item.name}`;
    }),
  );
  expect(requests).toHaveLength(20);
  expect(contracts.map((contract) => contract.source)).toEqual(requests);
});

const run = process.env.API_CONTRACT_TESTS === '1' ? describe : describe.skip;
run('Public API contracts (accounts off)', () => {
  let app: INestApplication<App>;
  beforeAll(async () => {
    expect(process.env.ENABLE_ACCOUNTS).toBe('false');
    expect(process.env.ENABLE_PRIVATE_FEATURES).toBe('false');
    const module = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = module.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(
      new ValidationPipe({
        transform: true,
        whitelist: true,
        forbidNonWhitelisted: true,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.init();
  }, 30000);
  afterAll(async () => {
    await app?.close();
  });

  it.each(contracts)('$source', async ({ path, status, check }) => {
    const response = await request(app.getHttpServer())
      .get(`/api/v1${typeof path === 'function' ? path() : path}`)
      .expect('Content-Type', /application\/json/)
      .expect(status);
    check(response.body);
  });

  it('keeps account routes absent', async () => {
    for (const path of [
      '/me',
      '/auth/cilogon/login',
      '/auth/cilogon/callback',
    ]) {
      await request(app.getHttpServer()).get(`/api/v1${path}`).expect(404);
    }
    await request(app.getHttpServer()).post('/api/v1/auth/logout').expect(404);
  });
});
