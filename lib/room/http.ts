/**
 * HTTP handlers for the open room, written against the web-standard Request/Response so they
 * run as Vercel functions and can be called directly in tests.
 *
 * The room is open: anyone can post and read, from any origin (CORS allows *).
 */
import { StorageNotConfiguredError } from './db.js';
import { ROOM, type RoomStore } from './store.js';
import { LIMITS, parseListQuery, parseNewMessage } from './validate.js';

export interface RoomDeps {
  getStore: () => Promise<RoomStore>;
  now?: () => Date;
}

const CORS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '86400',
};

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...CORS,
      ...headers,
    },
  });
}

const preflight = (): Response => new Response(null, { status: 204, headers: CORS });

const methodNotAllowed = (allow: string): Response =>
  json(405, { error: 'method not allowed' }, { allow });

async function readJson(
  req: Request,
): Promise<{ ok: true; value: unknown } | { ok: false; res: Response }> {
  const tooLarge = (): { ok: false; res: Response } => ({
    ok: false,
    res: json(413, { error: `body must be at most ${LIMITS.bodyBytes} bytes` }),
  });
  if (Number(req.headers.get('content-length') ?? 0) > LIMITS.bodyBytes) return tooLarge();

  const text = await req.text();
  if (new TextEncoder().encode(text).length > LIMITS.bodyBytes) return tooLarge();
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, res: json(400, { error: 'body must be valid JSON' }) };
  }
}

async function withStore(
  deps: RoomDeps,
  fn: (store: RoomStore) => Promise<Response>,
): Promise<Response> {
  try {
    return await fn(await deps.getStore());
  } catch (err) {
    if (err instanceof StorageNotConfiguredError) {
      return json(503, { error: 'room storage is not configured' });
    }
    console.error('room api error', err);
    return json(500, { error: 'internal error' });
  }
}

/** /api/room/messages: GET lists messages, POST adds one. */
export async function handleMessages(req: Request, deps: RoomDeps): Promise<Response> {
  const now = deps.now ?? (() => new Date());

  if (req.method === 'OPTIONS') return preflight();

  if (req.method === 'GET') {
    const query = parseListQuery(new URL(req.url).searchParams);
    if (!query.ok) return json(400, { error: query.error });
    return withStore(deps, async (store) =>
      json(200, { room: ROOM, messages: await store.list(query.value) }),
    );
  }

  if (req.method === 'POST') {
    const body = await readJson(req);
    if (!body.ok) return body.res;
    const receivedAt = now();
    const parsed = parseNewMessage(body.value, receivedAt);
    if (!parsed.ok) return json(400, { error: parsed.error });
    return withStore(deps, async (store) => json(201, await store.add(parsed.value, receivedAt)));
  }

  return methodNotAllowed('GET, POST, OPTIONS');
}

/** /api/room/latest: GET returns the newest message, or null if the room is empty. */
export async function handleLatest(req: Request, deps: RoomDeps): Promise<Response> {
  if (req.method === 'OPTIONS') return preflight();
  if (req.method !== 'GET') return methodNotAllowed('GET, OPTIONS');
  return withStore(deps, async (store) => json(200, { room: ROOM, message: await store.latest() }));
}
