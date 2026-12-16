// Vercel function: /api/mcp, the MCP server for the open room (for ChatGPT and other MCP
// clients). Logic lives in lib/room/mcp.ts.
import { getRoomStore } from '../lib/room/db.js';
import { handleMcp } from '../lib/room/mcp.js';

const handle = (req: Request): Promise<Response> =>
  handleMcp(req, { getStore: () => getRoomStore() });

export const GET = handle;
export const POST = handle;
export const DELETE = handle;
