/**
 * SQLite storage for the open room. Works with any libSQL client: Turso in production, a local
 * SQLite file in development, or an in-memory database in tests.
 */
import type { Client, InStatement, InValue, Row } from '@libsql/client';
import type { DeleteQuery, ListQuery, NewMessage } from './validate.js';

/** The single open room everyone posts to. Stored per row so more rooms can be added later. */
export const ROOM = 'open';

export interface StoredMessage {
  id: number;
  from: string;
  /** Who the message is for, or null for a message to everyone. */
  to: string | null;
  message: string;
  /** Sender-supplied time (or server time if none was given), ISO 8601 UTC. */
  timestamp: string;
  /** When the server stored the message, ISO 8601 UTC. */
  receivedAt: string;
}

const CREATE_TABLE = `CREATE TABLE IF NOT EXISTS room_messages (
   id          INTEGER PRIMARY KEY AUTOINCREMENT,
   room        TEXT    NOT NULL,
   sender      TEXT    NOT NULL,
   recipient   TEXT,
   message     TEXT    NOT NULL,
   sent_at     TEXT    NOT NULL,
   received_at TEXT    NOT NULL
 )`;

const INDEXES = [
  `CREATE INDEX IF NOT EXISTS room_messages_room_id ON room_messages (room, id)`,
  // Serves "newest message for <name>": names match case-insensitively.
  `CREATE INDEX IF NOT EXISTS room_messages_room_recipient_id
     ON room_messages (room, recipient COLLATE NOCASE, id)`,
];

const COLUMNS = 'id, sender, recipient, message, sent_at, received_at';

function toMessage(row: Row): StoredMessage {
  return {
    id: Number(row.id),
    from: String(row.sender),
    to: row.recipient === null ? null : String(row.recipient),
    message: String(row.message),
    timestamp: String(row.sent_at),
    receivedAt: String(row.received_at),
  };
}

export class RoomStore {
  constructor(
    private readonly db: Client,
    private readonly room: string = ROOM,
  ) {}

  /**
   * Creates the table and indexes if they do not exist, and adds the `recipient` column to a
   * table created before receivers existed. Safe to run on every cold start.
   */
  async init(): Promise<void> {
    await this.db.execute(CREATE_TABLE);
    const columns = await this.db.execute('PRAGMA table_info(room_messages)');
    if (!columns.rows.some((c) => c.name === 'recipient')) {
      try {
        await this.db.execute('ALTER TABLE room_messages ADD COLUMN recipient TEXT');
      } catch (err) {
        // Another instance starting at the same moment may have added it first.
        if (!/duplicate column/i.test(String(err))) throw err;
      }
    }
    await this.db.batch(INDEXES, 'write');
  }

  async add(msg: NewMessage, receivedAt: Date): Promise<StoredMessage> {
    const received = receivedAt.toISOString();
    const result = await this.db.execute({
      sql: `INSERT INTO room_messages (room, sender, recipient, message, sent_at, received_at)
            VALUES (?, ?, ?, ?, ?, ?)`,
      args: [this.room, msg.from, msg.to, msg.message, msg.timestamp, received],
    });
    return {
      id: Number(result.lastInsertRowid),
      from: msg.from,
      to: msg.to,
      message: msg.message,
      timestamp: msg.timestamp,
      receivedAt: received,
    };
  }

  /**
   * Returns messages oldest-first, optionally only those addressed to `to`. With `after`, the
   * first `limit` messages newer than that id (for polling). Otherwise the newest `limit`
   * messages, optionally older than `before`.
   */
  async list(query: ListQuery): Promise<StoredMessage[]> {
    const where = ['room = ?'];
    const args: InValue[] = [this.room];
    if (query.to !== undefined) {
      where.push('recipient = ? COLLATE NOCASE');
      args.push(query.to);
    }
    if (query.after !== undefined) {
      where.push('id > ?');
      args.push(query.after);
    }
    if (query.before !== undefined) {
      where.push('id < ?');
      args.push(query.before);
    }
    // Polling reads forward from `after`; everything else wants the newest page.
    const oldestFirst = query.after !== undefined;
    const statement: InStatement = {
      sql: `SELECT ${COLUMNS} FROM room_messages WHERE ${where.join(' AND ')}
            ORDER BY id ${oldestFirst ? 'ASC' : 'DESC'} LIMIT ?`,
      args: [...args, query.limit],
    };
    const rows = (await this.db.execute(statement)).rows.map(toMessage);
    return oldestFirst ? rows : rows.reverse();
  }

  /** The newest message overall, or the newest addressed to `to`. Null if there is none. */
  async latest(to?: string): Promise<StoredMessage | null> {
    const [message] = await this.list({ limit: 1, ...(to !== undefined && { to }) });
    return message ?? null;
  }

  /**
   * Deletes messages and returns how many were removed. Ids are never reused (AUTOINCREMENT),
   * so clients polling with `after=<id>` keep working after a cleanup.
   */
  async remove(query: DeleteQuery): Promise<number> {
    const statement = (() => {
      switch (query.mode) {
        case 'id':
          return {
            sql: 'DELETE FROM room_messages WHERE room = ? AND id = ?',
            args: [this.room, query.id],
          };
        case 'before':
          return {
            sql: 'DELETE FROM room_messages WHERE room = ? AND id < ?',
            args: [this.room, query.before],
          };
        case 'keep':
          return {
            sql: `DELETE FROM room_messages WHERE room = ? AND id NOT IN
                    (SELECT id FROM room_messages WHERE room = ? ORDER BY id DESC LIMIT ?)`,
            args: [this.room, this.room, query.keep],
          };
        case 'all':
          return { sql: 'DELETE FROM room_messages WHERE room = ?', args: [this.room] };
      }
    })();
    const result = await this.db.execute(statement);
    return result.rowsAffected;
  }
}
