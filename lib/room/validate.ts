/**
 * Input validation for the open room API. Pure functions, no I/O, so they are cheap to test
 * and the HTTP layer can reject bad input before touching the database.
 */

export const LIMITS = {
  /** Max length of a sender or receiver name, after trimming. */
  fromLength: 64,
  /** Max length of a message body. */
  messageLength: 2000,
  /** Max size of a POST body in bytes. */
  bodyBytes: 16 * 1024,
  /** Messages returned by GET when no limit is given. */
  pageDefault: 50,
  /** Upper bound on the limit query parameter. */
  pageMax: 200,
} as const;

export interface NewMessage {
  from: string;
  /** Who the message is for, or null for a message to everyone. */
  to: string | null;
  message: string;
  /** When the sender says the message was sent, normalised to ISO 8601 UTC. */
  timestamp: string;
}

export interface ListQuery {
  limit: number;
  /** Return only messages with id greater than this (for polling new messages). */
  after?: number;
  /** Return only messages with id less than this (for paging back through history). */
  before?: number;
  /** Return only messages addressed to this name (case-insensitive). */
  to?: string;
}

export interface LatestQuery {
  /** The newest message addressed to this name (case-insensitive), instead of the newest overall. */
  to?: string;
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/** Checks an optional name (sender or receiver): trimmed, 1 to 64 characters. */
function optionalName(raw: unknown, field: string): Parsed<string | null> {
  if (raw === undefined || raw === null) return { ok: true, value: null };
  if (typeof raw !== 'string' || raw.trim() === '') {
    return fail(`"${field}" must be a non-empty string`);
  }
  const name = raw.trim();
  if (name.length > LIMITS.fromLength) {
    return fail(`"${field}" must be at most ${LIMITS.fromLength} characters`);
  }
  return { ok: true, value: name };
}

/**
 * Validates a POST body. `to` is optional: the receiver's name. `timestamp` is optional: an ISO 8601 string or milliseconds since the
 * Unix epoch. When it is missing, the server time `now` is used.
 */
export function parseNewMessage(body: unknown, now: Date): Parsed<NewMessage> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return fail('body must be a JSON object with "from" and "message"');
  }
  const { from, to, message, timestamp } = body as Record<string, unknown>;

  if (from === undefined || from === null) return fail('"from" must be a non-empty string');
  const sender = optionalName(from, 'from');
  if (!sender.ok) return sender;
  const receiver = optionalName(to, 'to');
  if (!receiver.ok) return receiver;

  if (typeof message !== 'string' || message.trim() === '') {
    return fail('"message" must be a non-empty string');
  }
  if (message.length > LIMITS.messageLength) {
    return fail(`"message" must be at most ${LIMITS.messageLength} characters`);
  }

  let sentAt: Date;
  if (timestamp === undefined || timestamp === null) {
    sentAt = now;
  } else if (typeof timestamp === 'string' || typeof timestamp === 'number') {
    sentAt = new Date(timestamp);
    if (Number.isNaN(sentAt.getTime())) {
      return fail('"timestamp" must be an ISO 8601 string or milliseconds since the epoch');
    }
  } else {
    return fail('"timestamp" must be an ISO 8601 string or milliseconds since the epoch');
  }

  return {
    ok: true,
    value: {
      from: sender.value as string, // non-null: checked above
      to: receiver.value,
      message,
      timestamp: sentAt.toISOString(),
    },
  };
}

function positiveInt(raw: string | null, name: string): Parsed<number | undefined> {
  if (raw === null) return { ok: true, value: undefined };
  if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) {
    return fail(`"${name}" must be a positive integer`);
  }
  return { ok: true, value: Number(raw) };
}

/** What a DELETE removes. Exactly one mode per request, so a typo never wipes the room. */
export type DeleteQuery =
  | { mode: 'id'; id: number }
  | { mode: 'before'; before: number }
  | { mode: 'keep'; keep: number }
  | { mode: 'all' };

const DELETE_USAGE =
  'give exactly one of: id=<id>, before=<id>, keep=<count of newest to keep>, all=true';

/** Validates the DELETE query string. */
export function parseDeleteQuery(params: URLSearchParams): Parsed<DeleteQuery> {
  const given = ['id', 'before', 'keep', 'all'].filter((k) => params.has(k));
  if (given.length !== 1) return fail(DELETE_USAGE);
  const mode = given[0] as string;

  if (mode === 'all') {
    return params.get('all') === 'true' ? { ok: true, value: { mode: 'all' } } : fail(DELETE_USAGE);
  }
  const n = positiveInt(params.get(mode), mode);
  if (!n.ok) return n;
  const value = n.value as number; // present: params.has(mode) was checked above
  if (mode === 'id') return { ok: true, value: { mode: 'id', id: value } };
  if (mode === 'before') return { ok: true, value: { mode: 'before', before: value } };
  return { ok: true, value: { mode: 'keep', keep: value } };
}

/** The optional `to` query parameter. Present but blank is an error, not "everyone". */
function toParam(params: URLSearchParams): Parsed<string | undefined> {
  if (!params.has('to')) return { ok: true, value: undefined };
  const name = optionalName(params.get('to'), 'to');
  return name.ok ? { ok: true, value: name.value ?? undefined } : name;
}

/** Validates the GET /latest query string: optional `to`. */
export function parseLatestQuery(params: URLSearchParams): Parsed<LatestQuery> {
  const to = toParam(params);
  if (!to.ok) return to;
  return { ok: true, value: to.value !== undefined ? { to: to.value } : {} };
}

/** Validates the GET query string: `limit`, `to`, and at most one of `after` / `before`. */
export function parseListQuery(params: URLSearchParams): Parsed<ListQuery> {
  const limit = positiveInt(params.get('limit'), 'limit');
  if (!limit.ok) return limit;
  const after = positiveInt(params.get('after'), 'after');
  if (!after.ok) return after;
  const before = positiveInt(params.get('before'), 'before');
  if (!before.ok) return before;
  if (after.value !== undefined && before.value !== undefined) {
    return fail('use either "after" or "before", not both');
  }
  const to = toParam(params);
  if (!to.ok) return to;

  return {
    ok: true,
    value: {
      limit: Math.min(limit.value ?? LIMITS.pageDefault, LIMITS.pageMax),
      ...(after.value !== undefined && { after: after.value }),
      ...(before.value !== undefined && { before: before.value }),
      ...(to.value !== undefined && { to: to.value }),
    },
  };
}
