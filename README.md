# <img src="./logo.svg" width="32" height="32" align="absmiddle" alt=""> Oshi

Oshi lets an AI assistant use your [Simkl](https://simkl.com) account. Simkl is a service that tracks the movies, TV shows and anime you watch.

With Oshi, you can ask your assistant to:

- find movies, shows and anime
- show your watchlist, history, ratings and lists
- tell you which episodes come out next
- change your library, but only if you allow it

Oshi is an [MCP](https://modelcontextprotocol.io) server. MCP (Model Context Protocol) is a standard way for AI assistants to connect to other services. Oshi is built with [Mastra](https://mastra.ai).

The name: *Oshi* (推し) is Japanese for the favourite you support, as in the anime *Oshi no Ko*.

**Contents**

- [Quick start](#quick-start)
- [Run your own server](#run-your-own-server)
- [Choose what the assistant may do](#choose-what-the-assistant-may-do)
- [Add Oshi to your assistant](#add-oshi-to-your-assistant)
- [Sign in and sign out](#sign-in-and-sign-out)
- [What Oshi can do](#what-oshi-can-do)
- [Technical reference](#technical-reference)

## Quick start

Oshi is self-hosted: you run your own server with your own Simkl app. Anyone with a Simkl account who knows the address can sign in to it.

1. Set up your server. See [Run your own server](#run-your-own-server).
2. Add your server's read-only address to your AI assistant as an MCP server, for example `https://oshi.example.com/api/mcp/simkl/mcp`. See [Add Oshi to your assistant](#add-oshi-to-your-assistant).
3. Sign in with your Simkl account when your assistant asks.

The read-only address only lets the assistant **read** your Simkl data. It cannot change anything.

## Run your own server

You need Node.js 22.13 or newer and pnpm.

### 1. Register an app with Simkl

1. Go to <https://simkl.com/settings/developer/>.
2. Create an app of type *Server apps & services*.
3. Add this return address (redirect URI): `<your server address>/oauth/simkl/callback`. For a test on your own computer, use `http://localhost:4111/oauth/simkl/callback`.

### 2. Fill in the settings

Copy `.env.example` to `.env.local` and fill it in.

**Required**

| Setting | What to put |
| - | - |
| `PUBLIC_BASE_URL` | Your server's public address, for example `https://oshi.example.com`. |
| `SIMKL_CLIENT_ID`, `SIMKL_CLIENT_SECRET` | From your Simkl app. Keep the secret private. |
| `TOKEN_ENCRYPTION_KEY` | A random key. Create one with `openssl rand -base64 32`. It encrypts stored Simkl sign-ins. |
| `MCP_REQUEST_STATE_KEY` | Another random key, created the same way. It protects confirmations. Use the same value on every server. |

Keep both keys secret and back them up. If you lose `TOKEN_ENCRYPTION_KEY`, every user must sign in again.

**Optional**

| Setting | What it does |
| - | - |
| `TURSO_DATABASE_URL`, `TURSO_AUTH_TOKEN` | Use a Turso (LibSQL) database. Without them, Oshi uses local files (`mastra.db` and `mastra.oshi.db`). You need Turso if you run more than one server or the disk is not permanent. |
| `ENABLED_MODES` | Which addresses to offer: any of `read`, `write`, `write-unconfirmed`, separated by commas. Default: all three. To offer read access only, set `read`. |
| `MCP_RATE_LIMIT_PER_MIN` | Tool calls and notification checks per connection per minute. Default: 60. |
| `TRUST_PROXY_HEADERS` | Set to `1` only if your server sits behind a proxy that replaces the `X-Forwarded-For` and `x-mastra-public-host` headers on every request. Mastra Platform does. |
| `SIMKL_API_BASE_URL` | For tests only. Replaces `https://api.simkl.com`. |
| `MASTRA_PLATFORM_ACCESS_TOKEN`, `MASTRA_PROJECT_ID` | Send traces to Mastra Platform. Set automatically on Mastra Platform. |

### 3. Start the server

```sh
pnpm install
pnpm run build
set -a; . ./.env.local; set +a
node .mastra/output/index.mjs
```

The server listens on port 4111 (change it with `PORT`). Open `/health` to check that it runs. Use HTTPS for anything other than a test on your own computer.

### Or: deploy to Mastra Platform

1. Create a database: `pnpm exec mastra env db create --kind turso --project <project>`
2. Put your settings in `.env.production` and add `TRUST_PROXY_HEADERS=1`. The database settings are added automatically.
3. Deploy: `pnpm exec mastra deploy --project <project> --env-file .env.production`

## Choose what the assistant may do

You choose by picking one of three addresses on your server (`https://oshi.example.com` stands for your server's address). Nothing else changes this: there is no settings page, and the assistant cannot switch it.

| Address | The assistant can | Before each change |
| - | - | - |
| `https://oshi.example.com/api/mcp/simkl/mcp` | read only (recommended) | – |
| `https://oshi.example.com/api/mcp/simkl-write/mcp` | read and change | Oshi asks **you** to confirm |
| `https://oshi.example.com/api/mcp/simkl-write-unconfirmed/mcp` | read and change | Oshi does **not** ask |

To move to another address, add it and sign in again. Your sign-in for one address does not work on the others.

### When Oshi asks you to confirm

With the second address, every change works like this:

1. The assistant asks for a change, for example "remove *The Third Man* from my library".
2. Oshi shows you a form. It says exactly what will change: the action, the titles, how many, and side effects. For example: "Removing a title also deletes its rating."
3. The change happens only if you accept.

Confirm up to 10 titles at a time. Split long episode selections and keep whole-title removals separate from episode removals. When logging an earlier watch, include `watched_at` with its timezone offset. Otherwise Simkl uses the request time.

Each confirmation works only once and expires after 10 minutes.

Your assistant app must be able to show these forms. If it can't, Oshi refuses the change and explains why. It never changes your library without asking. If your app can't show forms, use the third address instead.

Some assistant apps have an "auto-approve" setting. That setting answers the app's own questions, not Oshi's form, so you still see the form.

**Limit:** Oshi can make sure the app answered the form, but it cannot prove that a person did. If an app accepts forms automatically, the confirmation does not protect you.

### When Oshi does not ask

With the third address, changes happen right away. Only your assistant app's own approval step, if it has one, stands in the way. Oshi warns you about this when you sign in, and every change it reports says that Oshi did not ask for confirmation.

## Add Oshi to your assistant

Use the address you chose above, with your server's address instead of `https://oshi.example.com`. The examples use the read-only address.

**Claude Code**

```sh
claude mcp add --transport http oshi https://oshi.example.com/api/mcp/simkl/mcp
```

Then type `/mcp` in Claude Code to sign in.

**Mastra Code**: add this to `~/.mastracode/mcp.json` (all projects) or `.mastracode/mcp.json` (one project). The empty `oauth` object tells Mastra Code to sign in.

```json
{
  "mcpServers": {
    "oshi": {
      "url": "https://oshi.example.com/api/mcp/simkl/mcp",
      "oauth": {}
    }
  }
}
```

Then restart Mastra Code and complete the sign-in. Type `/mcp` to check that Oshi is connected. The tools appear with an `oshi_` prefix, for example `oshi_simkl_search`.

**Codex**: add this to `~/.codex/config.toml`, then run `codex mcp login oshi`.

```toml
[mcp_servers.oshi]
url = "https://oshi.example.com/api/mcp/simkl/mcp"
```

**Cursor**: add this to `.cursor/mcp.json`.

```json
{ "mcpServers": { "oshi": { "url": "https://oshi.example.com/api/mcp/simkl/mcp" } } }
```

**VS Code**: add this to `.vscode/mcp.json`.

```json
{ "servers": { "oshi": { "type": "http", "url": "https://oshi.example.com/api/mcp/simkl/mcp" } } }
```

**Claude.ai**: go to *Settings → Connectors → Add custom connector* and paste the address.

**ChatGPT**: turn on developer mode, go to *Settings → Connectors* and paste the address.

## Sign in and sign out

When you add Oshi, your assistant app opens a sign-in page in your browser:

1. **Oshi's page** shows which app wants access, where you will return afterwards, and what the app will be allowed to do. Choose *Allow* or *Deny*.
2. **Simkl's page** asks you to sign in and allow access.
3. You return to your assistant app, which is now connected.

Oshi keeps your Simkl sign-in on its server, encrypted. Your assistant app never receives it.

To sign out, disconnect Oshi in your assistant app, or remove Oshi on Simkl at <https://simkl.com/settings/connected-apps>.

## What Oshi can do

Oshi offers eight lookup tools and four interactive views. The write addresses add two tools for making changes.

### Reading (all addresses)

| Tool | What it does |
| - | - |
| `simkl_search` | Find titles by name, by ID from another site (IMDb, TMDB, TVDB, MyAnimeList and others), or by file name. Pick a random title. Turn a link into a Simkl page. |
| `simkl_get_item` | Show details of one movie, show or anime, with its episodes if you want. Use `next_episode: true` for just the next scheduled airing. |
| `simkl_discover` | Show what's trending on Simkl, new on DVD, best rated, premiering, airing, by genre, or recently changed. |
| `simkl_calendar` | Find episodes and movie releases together or separately. Ask for upcoming releases, a month or a date range of up to 31 days. Public searches over 15 entries default to counts and up to five examples per category. Set `page: 1` to browse the full list. |
| `simkl_get_watch_history` | Find what you watched today, yesterday or between two dates in your timezone. |
| `simkl_get_library` | Use `action: items` with `ids` to check up to 50 titles at once. Show your library by type and status, what changed recently, your ratings, paused playbacks, and what others rated. |
| `simkl_get_lists` | Show your lists and what is in them. |
| `simkl_get_profile` | Show your account settings. For a public profile, pass a numeric `user_id` to get statistics, the latest title (`recent`) or the title together with its poster or fanart (`recent_cover`). |

Simkl does not offer a username lookup, a following feed or a friend’s full history through these endpoints. Ask for the numeric ID instead of guessing.

**Viewing history has limits.** Oshi uses recorded episode dates and the latest watch date for each title. It skips unknown dates and does not include separate rewatch sessions. An empty result means no recorded matches, not proof you watched nothing. The first episode query loads a more detailed library snapshot. Later queries reuse it.

One action needs more access: checking whether you have watched specific titles (`watched_status`). Simkl only allows this with write access, so it works only on the two write addresses.

**How fresh is the data?** Oshi keeps a copy of your library for up to 15 minutes, as Simkl asks apps to do. Answers about your library say how old the data is.

- Changes you make through Oshi show up right away.
- Oshi caches list pages for 15 minutes per account. Use `refresh: true` on `simkl_get_lists` to check a page now.
- Most lookups return compact results by default. Set `detail: "full"` to include all available fields, such as list notes and external IDs.
- Writes report Simkl’s response. Oshi does not make another request to verify a successful change. If the result is uncertain, refresh before retrying.
- If you change something on simkl.com, ask the assistant to refresh. (Technically: `refresh: true` on `simkl_get_library`, `simkl_get_watch_history` or `simkl_calendar`.)

### Changing (write addresses only)

| Tool | What it does |
| - | - |
| `simkl_update_library` | Add titles to a status (such as *Plan to Watch*), add or remove watch history, change watch dates and notes, rate titles or remove ratings, remove paused playbacks. |
| `simkl_manage_lists` | Create, edit and delete lists, add or remove titles, add or remove favorites. |

Oshi sends large changes in groups of 50 titles and reports the result of each group. Sometimes Oshi can't tell whether Simkl saved a change, for example when the connection drops. Then Oshi says so and does not try again, so nothing is added twice.

### Views (in apps that support them)

Some assistant apps can show small interactive views (the "MCP Apps" extension). Ordinary lookups do not open them. Ask explicitly, for example “Open my library as a board.” Oshi has four:

- **Title card**: poster, details and link for one title.
- **Library board**: your library, grouped by status.
- **Custom lists**: list names and counts, or the titles in a list in order.
- **Calendar**: upcoming episodes and releases, by day.

Other apps don't see the views; they get the same information as text.

### Notifications (in apps that support them)

Some assistant apps can receive notifications (the experimental "MCP Events" extension). Oshi sends two:

- **Library changed** (`simkl.library.changed`): something changed in your library, for example on simkl.com.
- **Episode airing** (`simkl.episode.airing`): an episode of a show you are watching airs in the next 24 hours.

Oshi checks for these every 15 minutes if you used it in the last 2 hours, and once a day otherwise. Notifications are kept for 7 days.

## Technical reference

### Sign-in endpoints

Oshi is its own OAuth 2.1 server for MCP clients. It passes sign-in on to Simkl (Simkl AUTH V2 with PKCE).

| Endpoint | Purpose |
| - | - |
| `GET /.well-known/oauth-protected-resource/api/mcp/<id>/mcp` | Protected-resource metadata (RFC 9728), one per address |
| `GET /.well-known/oauth-authorization-server` | Authorization-server metadata (RFC 8414) |
| `POST /oauth/register` | Dynamic client registration (RFC 7591), public clients |
| `GET /oauth/authorize` | Authorization code with PKCE S256 and one `resource` (RFC 8707); shows the approval page |
| `POST /oauth/authorize/consent` | Approval decision (CSRF-protected, bound to the browser) |
| `GET /oauth/simkl/callback` | Return address for Simkl |
| `POST /oauth/token` | Code exchange and refresh-token rotation |
| `POST /oauth/revoke` | Token revocation (RFC 7009) |

Clients can also identify themselves with an HTTPS `client_id` URL (Client ID Metadata Document).

### Details

- **Tokens:** Oshi's tokens are bound to one address (audience) and scope. Authorization codes work once. Refresh tokens rotate; reusing an old one revokes the grant. Simkl tokens are stored with AES-256-GCM.
- **Write addresses** require that Simkl returned the `media:write` scope.
- **Confirmations** use MCP elicitation (`input_required`). The continuation is signed (HMAC) and bound to the tool, its arguments and the grant. A newer request replaces an older pending one. A form declined at the protocol level can still be answered by the same app for up to 10 minutes; it still runs at most once.
- **Path allowlist:** all Mastra built-in routes (agents, tools, REST tool execution, OpenAPI, Studio) return 404, with or without a valid token. Builds do not include Studio. Host and Origin are checked on MCP and OAuth paths.
- **Rate limits:** per client IP, 10/min for registration, 30/min for authorization and 60/min for token and revocation. Per connection, `MCP_RATE_LIMIT_PER_MIN` counts `tools/call` and event polls and subscriptions; the handshake, listings and resource reads don't count. Over the limit, Oshi answers with a JSON-RPC error and `Retry-After`.
- **Simkl scheduling:** per Simkl user, 10 GET and 1 POST per second, and one call at a time; for the whole app, 50 GET and 5 POST per second. Limits are kept in the shared database. `429` is retried after about a second; write locks (`400 RATE_LIMIT`) within their window; `412` stops. Non-idempotent writes are never retried blindly.
- **Sync:** `/sync/activities` first, then `date_from` deltas. Removals are found through ID-only snapshots, rating changes through the ratings delta.
- **MCP Apps:** resources `ui://simkl/item-card` (`simkl_show_item`), `ui://simkl/library-board` (`simkl_show_library`), `ui://simkl/custom-list` (`simkl_show_list`) and `ui://simkl/calendar` (`simkl_show_calendar`). They show Simkl text only as text, load images only from `wsrv.nl` and `simkl.in` (strict CSP), and open links through the host.
- **MCP Events payloads:** `simkl.library.changed` sends `{ type: movies|tv|anime, changed: [watchlist, removed, ratings, playback], at }`; `simkl.episode.airing` sends `{ show: { title, simkl_url }, season, episode, airs_at, simkl_url }`. Events come from a durable log in the database, so they survive restarts. Each subscriber polls with its own cursor, and polling the same cursor again returns the same events.
- **Coverage:** the 9 tools cover all 54 Simkl API operations except scrobbling and the OAuth/PIN sign-in transport.

### Development

```sh
pnpm exec tsc --noEmit
pnpm exec vitest run
```

The tests use a fake Simkl API and temporary databases. The server tests build and start the real server.
