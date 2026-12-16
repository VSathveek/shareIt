/**
 * MCP server for the open room, so ChatGPT (or any MCP client) can send and read messages.
 *
 * Stateless Streamable HTTP: every request gets a fresh server and transport, which suits
 * serverless functions (no session to keep between requests). The tools reuse the same
 * validation and storage as the HTTP routes. There is deliberately no delete tool.
 */
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { StorageNotConfiguredError } from './db.js';
import type { RoomDeps } from './http.js';
import { ROOM, type RoomStore } from './store.js';
import { LIMITS, parseLatestQuery, parseListQuery, parseNewMessage } from './validate.js';

const name = z.string().min(1).max(LIMITS.fromLength);

const ok = (value: unknown): CallToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(value) }],
});

const fail = (error: string): CallToolResult => ({
  content: [{ type: 'text', text: `Error: ${error}` }],
  isError: true,
});

/** Runs a tool body against the store, turning storage failures into tool errors. */
async function withStore(
  deps: RoomDeps,
  fn: (store: RoomStore) => Promise<CallToolResult>,
): Promise<CallToolResult> {
  try {
    return await fn(await deps.getStore());
  } catch (err) {
    if (err instanceof StorageNotConfiguredError) return fail('room storage is not configured');
    console.error('room mcp error', err);
    return fail('internal error, try again');
  }
}

/** URLSearchParams from the defined tool arguments, so the HTTP query validation applies. */
function toParams(args: Record<string, string | number | undefined>): URLSearchParams {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(args)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params;
}

export function buildRoomMcpServer(deps: RoomDeps): McpServer {
  const now = deps.now ?? (() => new Date());
  const server = new McpServer(
    { name: 'shareit-open-room', version: '1.0.0' },
    {
      instructions:
        'A public chat room. Anyone can send messages and read them. A message can be addressed ' +
        'to one person with "to", or sent to everyone by leaving "to" out. Names are ' +
        'case-insensitive. Messages are public: "to" is an address, not privacy.',
    },
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send message',
      description:
        'Post a message to the open room. Set "to" to address it to one person, or leave it ' +
        'out to send it to everyone. The server records the current time.',
      inputSchema: {
        from: name.describe('Who the message is from (1-64 characters).'),
        message: z
          .string()
          .min(1)
          .max(LIMITS.messageLength)
          .describe('The message text (1-2000 characters).'),
        to: name.optional().describe('Receiver name. Omit to send to everyone.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
    },
    async ({ from, message, to }) => {
      const receivedAt = now();
      const parsed = parseNewMessage({ from, message, to }, receivedAt);
      if (!parsed.ok) return fail(parsed.error);
      return withStore(deps, async (store) => ok(await store.add(parsed.value, receivedAt)));
    },
  );

  server.registerTool(
    'list_messages',
    {
      title: 'List messages',
      description:
        'Read messages from the open room, oldest first. With no arguments, the newest 50. ' +
        'Use "after" with the highest id you have seen to get only newer messages, "before" ' +
        'for older history, and "to" for messages addressed to one person.',
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(LIMITS.pageMax)
          .optional()
          .describe('How many messages (1-200, default 50).'),
        after: z.number().int().min(1).optional().describe('Only messages with a larger id.'),
        before: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('Only messages with a smaller id. Do not combine with "after".'),
        to: name.optional().describe('Only messages addressed to this receiver name.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const query = parseListQuery(toParams(args));
      if (!query.ok) return fail(query.error);
      return withStore(deps, async (store) =>
        ok({ room: ROOM, messages: await store.list(query.value) }),
      );
    },
  );

  server.registerTool(
    'get_latest_message',
    {
      title: 'Get latest message',
      description:
        'Get the newest message in the open room. With "to", get the newest message addressed ' +
        'to that person instead (messages sent to everyone are not included). Use this when ' +
        'someone asks for the latest message for a name.',
      inputSchema: {
        to: name.optional().describe("The receiver's name."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async (args) => {
      const query = parseLatestQuery(toParams(args));
      if (!query.ok) return fail(query.error);
      const { to } = query.value;
      return withStore(deps, async (store) =>
        ok({ room: ROOM, ...(to !== undefined && { to }), message: await store.latest(to) }),
      );
    },
  );

  return server;
}

/** /api/mcp: answers MCP requests over Streamable HTTP with plain JSON responses. */
export async function handleMcp(req: Request, deps: RoomDeps): Promise<Response> {
  const server = buildRoomMcpServer(deps);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined, // stateless
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(req);
}
