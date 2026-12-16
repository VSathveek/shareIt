import { createClient } from '@libsql/client';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StorageNotConfiguredError } from '../lib/room/db.js';
import type { RoomDeps } from '../lib/room/http.js';
import { handleMcp } from '../lib/room/mcp.js';
import { RoomStore } from '../lib/room/store.js';

const URL_ = 'https://room.test/api/mcp';
const NOW = new Date('2026-12-16T10:00:00.000Z');

let deps: RoomDeps;
let client: Client;

/** A real MCP client whose HTTP requests go straight into the handler. */
async function connect(d: RoomDeps): Promise<Client> {
  const c = new Client({ name: 'test-client', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(URL_), {
    fetch: (input, init) => handleMcp(new Request(input, init), d),
  });
  await c.connect(transport);
  return c;
}

beforeEach(async () => {
  const store = new RoomStore(createClient({ url: ':memory:' }));
  await store.init();
  deps = { getStore: async () => store, now: () => NOW };
  client = await connect(deps);
});

afterEach(async () => {
  await client.close();
});

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const result = (await client.callTool({ name, arguments: args })) as CallToolResult;
  const first = result.content[0];
  const text = first && first.type === 'text' ? first.text : '';
  return { isError: result.isError === true, text, json: () => JSON.parse(text) };
};

describe('MCP server', () => {
  it('identifies itself and lists exactly the three tools (no delete)', async () => {
    expect(client.getServerVersion()?.name).toBe('shareit-open-room');
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'get_latest_message',
      'list_messages',
      'send_message',
    ]);
    const send = tools.find((t) => t.name === 'send_message');
    expect(send?.inputSchema.required).toEqual(['from', 'message']);
    expect(tools.find((t) => t.name === 'list_messages')?.annotations?.readOnlyHint).toBe(true);
  });

  it('send_message stores a message, with and without a receiver', async () => {
    const toBob = await call('send_message', { from: 'alice', to: 'bob', message: 'hi bob' });
    expect(toBob.isError).toBe(false);
    expect(toBob.json()).toMatchObject({
      id: 1,
      from: 'alice',
      to: 'bob',
      message: 'hi bob',
      timestamp: NOW.toISOString(),
    });
    expect((await call('send_message', { from: 'alice', message: 'hi all' })).json().to).toBeNull();
  });

  it('get_latest_message returns the newest overall, or for a receiver', async () => {
    await call('send_message', { from: 'a', to: 'bob', message: 'for bob' });
    await call('send_message', { from: 'a', message: 'for everyone' });

    expect((await call('get_latest_message')).json().message).toMatchObject({ id: 2 });
    const forBob = (await call('get_latest_message', { to: 'BOB' })).json();
    expect(forBob).toMatchObject({ to: 'BOB', message: { id: 1, message: 'for bob' } });
    expect((await call('get_latest_message', { to: 'nobody' })).json().message).toBeNull();
  });

  it('list_messages supports limit, after and to', async () => {
    for (const m of ['b1', 'e1', 'b2']) {
      await call('send_message', { from: 'a', to: m.startsWith('b') ? 'bob' : 'eve', message: m });
    }
    const texts = async (args: Record<string, unknown>): Promise<string[]> =>
      (await call('list_messages', args))
        .json()
        .messages.map((m: { message: string }) => m.message);

    expect(await texts({})).toEqual(['b1', 'e1', 'b2']);
    expect(await texts({ limit: 1 })).toEqual(['b2']);
    expect(await texts({ after: 1 })).toEqual(['e1', 'b2']);
    expect(await texts({ to: 'bob' })).toEqual(['b1', 'b2']);
  });

  it('reports invalid input as a tool error and stores nothing', async () => {
    const blank = await call('send_message', { from: 'a', message: '   ' });
    expect(blank.isError).toBe(true);
    expect(blank.text).toContain('"message"');

    const both = await call('list_messages', { after: 1, before: 3 });
    expect(both.isError).toBe(true);

    const missing = await call('send_message', { message: 'no sender' });
    expect(missing.isError).toBe(true);

    expect((await call('list_messages')).json().messages).toEqual([]);
  });

  it('reports a missing database as a tool error', async () => {
    const c = await connect({
      getStore: () => Promise.reject(new StorageNotConfiguredError('x')),
    });
    try {
      const result = (await c.callTool({
        name: 'get_latest_message',
        arguments: {},
      })) as CallToolResult;
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain('not configured');
    } finally {
      await c.close();
    }
  });
});
