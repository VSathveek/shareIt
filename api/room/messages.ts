// Vercel function: /api/room/messages (GET to read, POST to send, DELETE to clean up with the
// admin token). Logic lives in lib/room.
import { getRoomStore } from '../../lib/room/db.js';
import { handleMessages } from '../../lib/room/http.js';

const handle = (req: Request): Promise<Response> =>
  handleMessages(req, {
    getStore: () => getRoomStore(),
    adminToken: process.env.ROOM_ADMIN_TOKEN || undefined,
  });

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
export const OPTIONS = handle;
