# oura-mcp-worker

Personal, **read-only** remote [MCP](https://modelcontextprotocol.io/) server for the [Oura Ring API v2](https://cloud.ouraring.com/v2/docs), implemented as a TypeScript Cloudflare Worker.

The Worker exposes a Streamable HTTP MCP endpoint at `/mcp`, completes Oura OAuth2 once, stores tokens in Cloudflare KV, and refreshes them automatically. Every MCP tool is annotated `readOnlyHint: true` and the Oura client only issues `GET` requests to `/v2/usercollection/...`.

This project is meant to be deployed with **Wrangler to Cloudflare Workers**. It is not a Grok Build app.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/NolanFoster/oura-mcp-worker)

If you fork or rename this repository, update the Deploy button URL to your public GitHub or GitLab repo. Cloudflare's one-click deploy only works with public GitHub/GitLab sources.

## What you get

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | Liveness plus whether Oura tokens are stored. No secrets or health payloads. |
| `GET /auth` | `MCP_BEARER_TOKEN` as `Authorization: Bearer …` or `?token=` | Starts the one-time Oura OAuth flow. CSRF `state` is stored in KV. |
| `GET /callback` | OAuth `state` | Exchanges the authorization code and writes tokens to KV. |
| `/mcp` | `Authorization: Bearer <MCP_BEARER_TOKEN>` | Streamable HTTP MCP server. |

### MCP tools

| Tool | Oura endpoint |
| --- | --- |
| `get_personal_info` | `GET /v2/usercollection/personal_info` |
| `get_daily_sleep` | `GET /v2/usercollection/daily_sleep` |
| `get_sleep` | `GET /v2/usercollection/sleep` |
| `get_daily_readiness` | `GET /v2/usercollection/daily_readiness` |
| `get_daily_activity` | `GET /v2/usercollection/daily_activity` |
| `get_daily_stress` | `GET /v2/usercollection/daily_stress` |
| `get_daily_resilience` | `GET /v2/usercollection/daily_resilience` |
| `get_daily_spo2` | `GET /v2/usercollection/daily_spo2` |
| `get_heartrate` | `GET /v2/usercollection/heartrate` |
| `get_workouts` | `GET /v2/usercollection/workout` |
| `get_sessions` | `GET /v2/usercollection/session` |
| `get_tags` | `GET /v2/usercollection/enhanced_tag` |

### Date handling

- Tool `start_date` and `end_date` are **inclusive** calendar dates (`YYYY-MM-DD`).
- If both are omitted, the Worker uses the **last 7 days including today (UTC)**.
- Oura's API `end_date` is **exclusive** on several endpoints (notably daily activity, sleep periods, and workouts). This server therefore sends the day **after** your inclusive `end_date`.
- Example: asking for `start_date=2026-12-01` and `end_date=2026-12-07` calls Oura with `start_date=2026-12-01&end_date=2026-12-08`.
- `get_heartrate` accepts RFC 3339 datetimes, or the same inclusive dates expanded to UTC midnight bounds.

Oura retired Personal Access Tokens in December 2025. This Worker uses the OAuth2 authorization-code flow with PKCE.

## Prerequisites

- A Cloudflare account
- Node.js 20.3 or newer
- An Oura account and ring
- [Wrangler](https://developers.cloudflare.com/workers/wrangler/) (`npx wrangler` is enough)

## 1. Create a personal Oura OAuth app

1. Open the [Oura Developer Portal](https://developer.ouraring.com/applications) and sign in.
2. Create a new application for personal use. Personal apps can authorize a small number of users without extra Oura approval.
3. Note the **Client ID** and **Client Secret**.
4. After the Worker is deployed, add this redirect URI (exact match):

   ```text
   https://<your-worker-subdomain>.workers.dev/callback
   ```

   If you use a custom domain, register `https://<your-domain>/callback` instead.

Request scopes used by this Worker: `personal daily heartrate workout tag session spo2`.

## 2. Create the KV namespace

`wrangler.jsonc` binds KV as `OURA_TOKENS` and does **not** hardcode an account-specific namespace id. Wrangler and the Deploy to Cloudflare button auto-provision the namespace.

To create it yourself:

```bash
npx wrangler kv namespace create OURA_TOKENS
```

If Wrangler writes a generated `id` into `wrangler.jsonc` after deploy, that id belongs to **your** account. Do not copy someone else's id into a fork.

## 3. Set Cloudflare secrets

```bash
npx wrangler secret put OURA_CLIENT_ID
npx wrangler secret put OURA_CLIENT_SECRET
npx wrangler secret put MCP_BEARER_TOKEN
```

Generate the MCP bearer token with:

```bash
openssl rand -hex 32
```

For local development, copy `.dev.vars.example` to `.dev.vars` and fill in the same three values.

## 4. Deploy with Wrangler

```bash
npm install
npx wrangler deploy
```

Or use the **Deploy to Cloudflare** button at the top of this README. The button clones this repo into your GitHub account, provisions the KV binding, and prompts for the secrets declared in `.dev.vars.example`.

After deploy, confirm:

```bash
curl https://<your-worker-subdomain>.workers.dev/health
```

## 5. Run the one-time `/auth` flow

`/auth` is protected so a random visitor cannot overwrite the stored Oura token.

Open this URL in a browser (query token is accepted because the Oura redirect is a top-level navigation):

```text
https://<your-worker-subdomain>.workers.dev/auth?token=<MCP_BEARER_TOKEN>
```

Alternatively send `Authorization: Bearer <MCP_BEARER_TOKEN>`.

Sign in to Oura, approve the requested scopes, and wait for the success page. Tokens are stored in KV. Access tokens are refreshed automatically when they are expired or within five minutes of expiry. Refresh writes the new access/refresh pair as a single KV value.

## 6. Connect an MCP client

Point a Streamable HTTP MCP client at:

```text
https://<your-worker-subdomain>.workers.dev/mcp
```

Send:

```http
Authorization: Bearer <MCP_BEARER_TOKEN>
```

Example with curl (legacy `initialize`):

```bash
curl -s https://<your-worker-subdomain>.workers.dev/mcp \
  -H "Authorization: Bearer $MCP_BEARER_TOKEN" \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0.0.0"}}}'
```

## Local development

```bash
npm install
cp .dev.vars.example .dev.vars
npx wrangler dev
```

Register `http://localhost:8787/callback` as an Oura redirect URI if you authorize locally.

## Scripts

```bash
npm run typecheck
npm run lint
npm test
npx wrangler deploy --dry-run
```

## CI and production deploy

- `.github/workflows/ci.yml` runs type-check, lint, and tests on every push and pull request.
- `.github/workflows/deploy.yml` deploys on `main` and `workflow_dispatch` using the `CLOUDFLARE_API_TOKEN` repository secret.

Create a Cloudflare API token with **Edit Cloudflare Workers** permission and store it as `CLOUDFLARE_API_TOKEN` in GitHub Actions secrets. Also set the three Worker secrets on the Cloudflare Worker (dashboard or `wrangler secret put`) before the first production deploy.

## Security notes

- `/mcp` requires a bearer token compared with a timing-safe equality check.
- `/auth` requires the same secret so visitors cannot start a new OAuth grant.
- `/callback` accepts a grant only when the CSRF `state` exists in KV, then deletes that state.
- The Oura client refuses non-GET methods and any path outside the allowlisted `/v2/usercollection/...` routes.
- Logs record event names, paths, and HTTP status codes. They never include tokens, client secrets, or Oura health payloads.

## License

MIT. See [LICENSE](LICENSE).
