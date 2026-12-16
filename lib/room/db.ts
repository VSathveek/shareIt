/**
 * Connects to the room database once per serverless instance and reuses the connection.
 *
 * TURSO_DATABASE_URL: libsql://<db>.turso.io in production, or file:room.db for a local
 * SQLite file. TURSO_AUTH_TOKEN: required for Turso, not needed for a local file.
 */
import { createClient } from '@libsql/client';
import { RoomStore } from './store.js';

export class StorageNotConfiguredError extends Error {}

let ready: Promise<RoomStore> | null = null;

export function getRoomStore(env: NodeJS.ProcessEnv = process.env): Promise<RoomStore> {
  if (!ready) {
    const url = env.TURSO_DATABASE_URL;
    if (!url) {
      return Promise.reject(new StorageNotConfiguredError('TURSO_DATABASE_URL is not set'));
    }
    const store = new RoomStore(
      createClient({ url, authToken: env.TURSO_AUTH_TOKEN || undefined }),
    );
    const pending = store.init().then(() => store);
    // If setup fails (e.g. a network blip), try again on the next request instead of failing forever.
    pending.catch(() => {
      if (ready === pending) ready = null;
    });
    ready = pending;
  }
  return ready;
}
