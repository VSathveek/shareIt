# Phase 15: Open Room API

A single open message room. Anyone can post a message and anyone can read them, over plain HTTPS
with JSON. Messages are stored in SQLite (Turso in production). Independent of signaling.

## Endpoints

### `POST /api/room/messages`: send a message

```bash
curl -X POST https://<your-app>.vercel.app/api/room/messages \
  -H "content-type: application/json" \
  -d '{"from": "alice", "to": "bob", "message": "hello bob", "timestamp": "2026-12-16T14:30:00Z"}'
```

| Field       | Required | Rules                                                                   |
| ----------- | -------- | ----------------------------------------------------------------------- |
| `from`      | yes      | who sent it; 1 to 64 characters (trimmed)                               |
| `to`        | no       | who it is for; 1 to 64 characters (trimmed); omit for everyone          |
| `message`   | yes      | 1 to 2000 characters, not only whitespace                               |
| `timestamp` | no       | ISO 8601 string or milliseconds since the epoch; server time if omitted |

Returns `201` with the stored message:

```json
{
  "id": 1,
  "from": "alice",
  "to": "bob",
  "message": "hello bob",
  "timestamp": "2026-12-16T14:30:00.000Z",
  "receivedAt": "2026-12-16T14:30:01.120Z"
}
```

`timestamp` is what the sender claims; `receivedAt` is when the server stored it. Messages are
ordered by `id` (arrival order), not by the sender's timestamp.

### `GET /api/room/messages`: read messages

Returns `{ "room": "open", "messages": [...] }`, oldest first.

| Query       | Meaning                                                            |
| ----------- | ------------------------------------------------------------------ |
| (none)      | the newest 50 messages                                             |
| `limit=N`   | the newest N (max 200)                                             |
| `after=ID`  | messages newer than `ID`, for polling: pass the last `id` you have |
| `before=ID` | messages older than `ID`, for paging back through history          |
| `to=NAME`   | only messages addressed to `NAME`; combines with the others        |

### `GET /api/room/latest`: the newest message

Returns `{ "room": "open", "message": {...} }`, or `"message": null` if the room is empty.

With `?to=NAME`, returns the newest message addressed to `NAME` instead:
`{ "room": "open", "to": "bob", "message": {...} }`, or `"message": null` if nothing was sent to
that name. Messages sent to everyone (no `to`) are not included.

Names match case-insensitively (`Bob` and `bob` are the same receiver). Anyone can read any
receiver's messages: `to` is an address, not privacy.

### `DELETE /api/room/messages`: clean up (admin only)

Needs the admin token (the `ROOM_ADMIN_TOKEN` environment variable in Vercel) as a header:
`Authorization: Bearer <token>`. Without it the route answers `401`; if the variable is not set,
deleting is disabled (`503`). Give exactly one of these query parameters:

| Query       | Deletes                                   |
| ----------- | ----------------------------------------- |
| `id=ID`     | the one message with that id              |
| `before=ID` | every message older than `ID`             |
| `keep=N`    | everything except the newest `N` messages |
| `all=true`  | every message                             |

Returns `{ "room": "open", "deleted": <count> }`. Ids are never reused, so clients polling with
`after=<id>` keep working after a cleanup.

```powershell
Invoke-RestMethod -Method Delete -Uri "https://<your-app>.vercel.app/api/room/messages?keep=1000" `
  -Headers @{ Authorization = "Bearer <token>" }
```

### Errors

JSON `{ "error": "..." }` with `400` (invalid input), `401` (missing or wrong admin token),
`405` (wrong method), `413` (body over 16 KB), `503` (database or admin token not configured),
`500` (database failure). CORS allows any origin.

## MCP server (ChatGPT and other MCP clients)

`https://<your-app>.vercel.app/api/mcp` is an MCP server (Streamable HTTP, stateless, JSON
responses, no authentication). Tools:

| Tool                 | Arguments                                 | Does                             |
| -------------------- | ----------------------------------------- | -------------------------------- |
| `send_message`       | `from`, `message`, optional `to`          | posts a message (server time)    |
| `list_messages`      | optional `limit`, `after`, `before`, `to` | same as `GET /api/room/messages` |
| `get_latest_message` | optional `to`                             | same as `GET /api/room/latest`   |

The tools use the same validation and storage as the HTTP routes. There is no delete tool, so a
connected assistant can never wipe the room. Code: `lib/room/mcp.ts`, `api/mcp.ts`; tests in
`test/mcp.test.ts` drive it with the official MCP client.

## Code

- `api/room/messages.ts`, `api/room/latest.ts`: thin Vercel function entry points.
- `lib/room/validate.ts`: input rules. `lib/room/store.ts`: SQLite schema and queries.
  `lib/room/http.ts`: request handling. `lib/room/db.ts`: one connection per instance.
- `test/room.test.ts`: 30 tests against an in-memory SQLite database (`npm run test:api`).
- `vercel.json`: the SPA rewrite now skips `/api/*` so the functions are reachable.

The table (`room_messages`) is created automatically on first request.

## Hosting

Vercel functions have no persistent disk, so the SQLite database lives in Turso (hosted
SQLite/libSQL):

1. Vercel dashboard → project → Storage (or Marketplace) → add **Turso** → create a database and
   connect it to the project. This sets `TURSO_DATABASE_URL` and `TURSO_AUTH_TOKEN`.
   (Without the integration: create a database at turso.tech and add both variables by hand.)
2. Redeploy. `GET /api/room/latest` should return `{"room":"open","message":null}`.

Local development: set `TURSO_DATABASE_URL=file:room.db` (a plain SQLite file, no token) and run
`vercel dev`.

## Limitations

- **Open write access.** Anyone can post, and nothing limits how much. A spammer could fill the
  database or use up the Turso free tier. Add a Vercel Firewall rate-limit rule on
  `/api/room/messages` before sharing the URL widely.
- **Polling, not push.** Clients poll `?after=<last id>`; there is no live stream.
- **Sender names are not verified.** `from` is whatever the client sends.
