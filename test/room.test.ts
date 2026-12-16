import { createClient } from '@libsql/client';
import { beforeEach, describe, expect, it } from 'vitest';
import { StorageNotConfiguredError, getRoomStore } from '../lib/room/db.js';
import { handleLatest, handleMessages, type RoomDeps } from '../lib/room/http.js';
import { RoomStore } from '../lib/room/store.js';
import { LIMITS } from '../lib/room/validate.js';

const BASE = 'https://room.test/api/room';
const NOW = new Date('2026-12-16T10:00:00.000Z');

let deps: RoomDeps;

beforeEach(async () => {
  const store = new RoomStore(createClient({ url: ':memory:' }));
  await store.init();
  deps = { getStore: async () => store, now: () => NOW };
});

const post = (body: unknown): Promise<Response> =>
  handleMessages(
    new Request(`${BASE}/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    deps,
  );

/** Response bodies in these tests are plain JSON objects. */
type Body = Record<string, unknown> & { error?: string; timestamp?: string; from?: string };
const read = async (res: Response): Promise<Body> => (await res.json()) as Body;

const get = (query = ''): Promise<Response> =>
  handleMessages(new Request(`${BASE}/messages${query}`), deps);

describe('POST /api/room/messages', () => {
  it('stores a message and returns it with an id', async () => {
    const res = await post({
      from: 'alice',
      message: 'hello room',
      timestamp: '2026-12-16T09:59:00Z',
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.json()).toEqual({
      id: 1,
      from: 'alice',
      message: 'hello room',
      timestamp: '2026-12-16T09:59:00.000Z',
      receivedAt: NOW.toISOString(),
    });
  });

  it('uses server time when timestamp is missing, and accepts epoch milliseconds', async () => {
    expect((await read(await post({ from: 'a', message: 'x' }))).timestamp).toBe(NOW.toISOString());
    const ms = Date.UTC(2026, 0, 1);
    expect((await read(await post({ from: 'a', message: 'y', timestamp: ms }))).timestamp).toBe(
      '2026-01-01T00:00:00.000Z',
    );
  });

  it('trims the sender name', async () => {
    expect((await read(await post({ from: '  bob ', message: 'hi' }))).from).toBe('bob');
  });

  it.each([
    [{ message: 'no sender' }, '"from"'],
    [{ from: '   ', message: 'blank sender' }, '"from"'],
    [{ from: 'x'.repeat(LIMITS.fromLength + 1), message: 'long sender' }, '"from"'],
    [{ from: 'a' }, '"message"'],
    [{ from: 'a', message: '  ' }, '"message"'],
    [{ from: 'a', message: 'x'.repeat(LIMITS.messageLength + 1) }, '"message"'],
    [{ from: 'a', message: 'b', timestamp: 'not a date' }, '"timestamp"'],
    [{ from: 'a', message: 'b', timestamp: true }, '"timestamp"'],
    [['not', 'an', 'object'], 'JSON object'],
  ])('rejects invalid body %j', async (body, field) => {
    const res = await post(body);
    expect(res.status).toBe(400);
    expect((await read(res)).error).toContain(field);
  });

  it('rejects malformed JSON', async () => {
    const res = await post('{"from": "a",');
    expect(res.status).toBe(400);
    expect((await read(res)).error).toBe('body must be valid JSON');
  });

  it('rejects oversized bodies', async () => {
    const res = await post({ from: 'a', message: 'x'.repeat(LIMITS.bodyBytes) });
    expect(res.status).toBe(413);
  });
});

describe('GET /api/room/messages', () => {
  beforeEach(async () => {
    for (let i = 1; i <= 5; i++) await post({ from: 'u', message: `m${i}` });
  });

  const texts = async (res: Response): Promise<string[]> =>
    ((await res.json()) as { messages: { message: string }[] }).messages.map((m) => m.message);

  it('returns all messages oldest first', async () => {
    const res = await get();
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(await texts(res)).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
  });

  it('limit returns the newest N', async () => {
    expect(await texts(await get('?limit=2'))).toEqual(['m4', 'm5']);
  });

  it('after returns only newer messages (polling)', async () => {
    expect(await texts(await get('?after=3'))).toEqual(['m4', 'm5']);
    expect(await texts(await get('?after=5'))).toEqual([]);
  });

  it('before pages back through history', async () => {
    expect(await texts(await get('?before=4&limit=2'))).toEqual(['m2', 'm3']);
  });

  it('caps limit at the maximum', async () => {
    expect((await get(`?limit=${LIMITS.pageMax + 1000}`)).status).toBe(200);
  });

  it.each(['?limit=0', '?limit=abc', '?after=-1', '?after=1&before=3'])(
    'rejects bad query %s',
    async (q) => {
      expect((await get(q)).status).toBe(400);
    },
  );
});

describe('GET /api/room/latest', () => {
  const latest = (): Promise<Response> => handleLatest(new Request(`${BASE}/latest`), deps);

  it('returns null for an empty room', async () => {
    expect(await (await latest()).json()).toEqual({ room: 'open', message: null });
  });

  it('returns the newest message', async () => {
    await post({ from: 'a', message: 'first' });
    await post({ from: 'b', message: 'second' });
    const body = await read(await latest());
    expect(body.message).toMatchObject({ id: 2, from: 'b', message: 'second' });
  });

  it('only allows GET', async () => {
    const res = await handleLatest(
      new Request(`${BASE}/latest`, { method: 'POST', body: '{}' }),
      deps,
    );
    expect(res.status).toBe(405);
  });
});

describe('http plumbing', () => {
  it('answers CORS preflight', async () => {
    const res = await handleMessages(new Request(`${BASE}/messages`, { method: 'OPTIONS' }), deps);
    expect(res.status).toBe(204);
    expect(res.headers.get('access-control-allow-methods')).toContain('POST');
  });

  it('rejects other methods', async () => {
    expect(
      (await handleMessages(new Request(`${BASE}/messages`, { method: 'PUT' }), deps)).status,
    ).toBe(405);
  });

  it('returns 503 when the database is not configured', async () => {
    const unconfigured: RoomDeps = { getStore: () => getRoomStore({}) };
    const res = await handleMessages(new Request(`${BASE}/messages`), unconfigured);
    expect(res.status).toBe(503);
    await expect(getRoomStore({})).rejects.toBeInstanceOf(StorageNotConfiguredError);
  });

  it('returns 500 without leaking details when the database fails', async () => {
    const broken: RoomDeps = { getStore: async () => Promise.reject(new Error('disk on fire')) };
    const original = console.error;
    console.error = () => {};
    try {
      const res = await handleMessages(new Request(`${BASE}/messages`), broken);
      expect(res.status).toBe(500);
      expect(await res.json()).toEqual({ error: 'internal error' });
    } finally {
      console.error = original;
    }
  });
});

describe('DELETE /api/room/messages', () => {
  const TOKEN = 'test-admin-token';

  const del = (
    query: string,
    token: string | null = TOKEN,
    adminToken: string | null = TOKEN, // null = no token configured
  ) =>
    handleMessages(
      new Request(`${BASE}/messages${query}`, {
        method: 'DELETE',
        headers: token === null ? {} : { authorization: `Bearer ${token}` },
      }),
      { ...deps, adminToken: adminToken ?? undefined },
    );

  const ids = async (): Promise<number[]> =>
    ((await (await get()).json()) as { messages: { id: number }[] }).messages.map((m) => m.id);

  beforeEach(async () => {
    for (let i = 1; i <= 5; i++) await post({ from: 'u', message: `m${i}` });
  });

  it('is disabled when no admin token is configured', async () => {
    const res = await del('?all=true', TOKEN, null);
    expect(res.status).toBe(503);
    expect(await ids()).toEqual([1, 2, 3, 4, 5]);
  });

  it.each([
    ['no token', null],
    ['wrong token', 'nope'],
    ['empty token', ''],
  ])('rejects %s with 401 and deletes nothing', async (_label, token) => {
    const res = await del('?all=true', token);
    expect(res.status).toBe(401);
    expect(await ids()).toEqual([1, 2, 3, 4, 5]);
  });

  it('deletes one message by id', async () => {
    expect(await read(await del('?id=3'))).toEqual({ room: 'open', deleted: 1 });
    expect(await ids()).toEqual([1, 2, 4, 5]);
  });

  it('reports 0 when the id does not exist', async () => {
    expect((await read(await del('?id=99'))).deleted).toBe(0);
  });

  it('deletes everything older than an id', async () => {
    expect((await read(await del('?before=4'))).deleted).toBe(3);
    expect(await ids()).toEqual([4, 5]);
  });

  it('keeps only the newest N', async () => {
    expect((await read(await del('?keep=2'))).deleted).toBe(3);
    expect(await ids()).toEqual([4, 5]);
  });

  it('deletes everything with all=true, and new ids keep increasing', async () => {
    expect((await read(await del('?all=true'))).deleted).toBe(5);
    expect(await ids()).toEqual([]);
    expect((await read(await post({ from: 'u', message: 'after cleanup' }))).id).toBe(6);
  });

  it.each(['', '?all=1', '?all=true&id=1', '?id=0', '?keep=abc', '?limit=5'])(
    'rejects unclear query %j without deleting',
    async (q) => {
      expect((await del(q)).status).toBe(400);
      expect(await ids()).toEqual([1, 2, 3, 4, 5]);
    },
  );

  it('allows DELETE and the authorization header in CORS', async () => {
    const res = await handleMessages(new Request(`${BASE}/messages`, { method: 'OPTIONS' }), deps);
    expect(res.headers.get('access-control-allow-methods')).toContain('DELETE');
    expect(res.headers.get('access-control-allow-headers')).toContain('authorization');
  });
});
