/**
 * SQLite storage for the open room. Works with any libSQL client: Turso in production, a local
 * SQLite file in development, or an in-memory database in tests.
 */
import type { Client, Row } from '@libsql/client';
import type { DeleteQuery, ListQuery, NewMessage } from './validate.js';

/** The single open room everyone posts to. Stored per row so more rooms can be added later. */
export const ROOM = 'open';

export interface StoredMessage {
  id: number;
  from: string;
  message: string;
  /** Sender-supplied time (or server time if none was given), ISO 8601 UTC. */
  timestamp: string;
  /** When the server stored the message, ISO 8601 UTC. */
  receivedAt: string;
}

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS room_messages (
     id          INTEGER PRIMARY KEY AUTOINCREMENT,
     room        TEXT    NOT NULL,
     sender      TEXT    NOT NULL,
     message     TEXT    NOT NULL,
     sent_at     TEXT    NOT NULL,
     received_at TEXT    NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS room_messages_room_id ON room_messages (room, id)`,
];

const COLUMNS = 'id, sender, message, sent_at, received_at';

function toMessage(row: Row): StoredMessage {
  return {
    id: Number(row.id),
    from: String(row.sender),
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

  /** Creates the table and index if they do not exist. Safe to run on every cold start. */
  async init(): Promise<void> {
    await this.db.batch(SCHEMA, 'write');
  }

  async add(msg: NewMessage, receivedAt: Date): Promise<StoredMessage> {
    const received = receivedAt.toISOString();
    const result = await this.db.execute({
      sql: 'INSERT INTO room_messages (room, sender, message, sent_at, received_at) VALUES (?, ?, ?, ?, ?)',
      args: [this.room, msg.from, msg.message, msg.timestamp, received],
    });
    return {
      id: Number(result.lastInsertRowid),
      from: msg.from,
      message: msg.message,
      timestamp: msg.timestamp,
      receivedAt: received,
    };
  }

  /**
   * Returns messages oldest-first. With `after`, the first `limit` messages newer than that id
   * (for polling). Otherwise the newest `limit` messages, optionally older than `before`.
   */
  async list(query: ListQuery): Promise<StoredMessage[]> {
    if (query.after !== undefined) {
      const result = await this.db.execute({
        sql: `SELECT ${COLUMNS} FROM room_messages WHERE room = ? AND id > ? ORDER BY id ASC LIMIT ?`,
        args: [this.room, query.after, query.limit],
      });
      return result.rows.map(toMessage);
    }

    const result =
      query.before !== undefined
        ? await this.db.execute({
            sql: `SELECT ${COLUMNS} FROM room_messages WHERE room = ? AND id < ? ORDER BY id DESC LIMIT ?`,
            args: [this.room, query.before, query.limit],
          })
        : await this.db.execute({
            sql: `SELECT ${COLUMNS} FROM room_messages WHERE room = ? ORDER BY id DESC LIMIT ?`,
            args: [this.room, query.limit],
          });
    return result.rows.map(toMessage).reverse();
  }

  async latest(): Promise<StoredMessage | null> {
    const [message] = await this.list({ limit: 1 });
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
