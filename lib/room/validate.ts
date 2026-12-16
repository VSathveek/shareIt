/**
 * Input validation for the open room API. Pure functions, no I/O, so they are cheap to test
 * and the HTTP layer can reject bad input before touching the database.
 */

export const LIMITS = {
  /** Max length of the sender name, after trimming. */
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
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

/**
 * Validates a POST body. `timestamp` is optional: an ISO 8601 string or milliseconds since the
 * Unix epoch. When it is missing, the server time `now` is used.
 */
export function parseNewMessage(body: unknown, now: Date): Parsed<NewMessage> {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) {
    return fail('body must be a JSON object with "from" and "message"');
  }
  const { from, message, timestamp } = body as Record<string, unknown>;

  if (typeof from !== 'string' || from.trim() === '') {
    return fail('"from" must be a non-empty string');
  }
  const sender = from.trim();
  if (sender.length > LIMITS.fromLength) {
    return fail(`"from" must be at most ${LIMITS.fromLength} characters`);
  }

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

  return { ok: true, value: { from: sender, message, timestamp: sentAt.toISOString() } };
}

function positiveInt(raw: string | null, name: string): Parsed<number | undefined> {
  if (raw === null) return { ok: true, value: undefined };
  if (!/^\d+$/.test(raw) || Number(raw) <= 0 || !Number.isSafeInteger(Number(raw))) {
    return fail(`"${name}" must be a positive integer`);
  }
  return { ok: true, value: Number(raw) };
}

/** Validates the GET query string: `limit`, and at most one of `after` / `before`. */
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

  return {
    ok: true,
    value: {
      limit: Math.min(limit.value ?? LIMITS.pageDefault, LIMITS.pageMax),
      ...(after.value !== undefined && { after: after.value }),
      ...(before.value !== undefined && { before: before.value }),
    },
  };
}
