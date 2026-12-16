// Vercel function: /api/room/latest (GET the newest message). Logic lives in lib/room.
import { getRoomStore } from '../../lib/room/db.js';
import { handleLatest } from '../../lib/room/http.js';

const handle = (req: Request): Promise<Response> =>
  handleLatest(req, { getStore: () => getRoomStore() });

export const GET = handle;
export const OPTIONS = handle;
