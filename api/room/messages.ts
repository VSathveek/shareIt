// Vercel function: /api/room/messages (GET to read, POST to send). Logic lives in lib/room.
import { getRoomStore } from '../../lib/room/db.js';
import { handleMessages } from '../../lib/room/http.js';

const handle = (req: Request): Promise<Response> =>
  handleMessages(req, { getStore: () => getRoomStore() });

export const GET = handle;
export const POST = handle;
export const OPTIONS = handle;
