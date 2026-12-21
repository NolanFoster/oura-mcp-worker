# oura-mcp-worker

Personal, **read-only** remote [MCP](https://modelcontextprotocol.io/) server for the [Oura Ring API v2](https://cloud.ouraring.com/v2/docs), implemented as a TypeScript Cloudflare Worker.

The Worker exposes a Streamable HTTP MCP endpoint at `/mcp` protected by **MCP OAuth**, so it works as a Claude.ai / Claude Desktop custom connector with no headers. Connecting a client signs you in to Oura; only the owner's Oura account is accepted. Oura tokens are stored in Cloudflare KV and refreshed automatically. Every MCP tool is annotated `readOnlyHint: true` and the Oura client only issues `GET` requests to `/v2/usercollection/...`.

This project is meant to be deployed with **Wrangler to Cloudflare Workers**. It is not a Grok Build app.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/NolanFoster/oura-mcp-worker)

If you fork or rename this repository, update the Deploy button URL to your public GitHub or GitLab repo. Cloudflare's one-click deploy only works with public GitHub/GitLab sources.

## What you get

| Route | Auth | Purpose |
| --- | --- | --- |
| `/mcp` | MCP OAuth access token, or optional `MCP_BEARER_TOKEN` | Streamable HTTP MCP server. Unauthenticated requests get a `401` pointing at the OAuth metadata. |
| `GET/POST /authorize` | Consent page, then Oura sign-in | Shows which client is asking and where access goes, then hands off to Oura. |
| `GET /callback` | OAuth `state` bound to your browser | Exchanges the Oura code, checks the owner, stores tokens, completes the MCP grant. |
| `/token`, `/register`, `/.well-known/*` | n/a | Served by [`workers-oauth-provider`](https://github.com/cloudflare/workers-oauth-provider): token issuance and refresh, dynamic client registration, discovery metadata. |
| `GET /health` | none | Liveness plus whether Oura tokens are stored. |
| `GET /auth` | `MCP_BEARER_TOKEN` | Optional legacy setup: Oura sign-in without an MCP client. |

### Who can connect

Anyone can register an MCP client, but every authorization ends with an Oura sign-in, and the Worker reads the Oura account id from `personal_info` before storing anything:

- If `OURA_OWNER_ID` is set, only that account is accepted.
- Otherwise the **first** Oura account to sign in is claimed as owner (stored in KV as `oura:owner`). Connect your own client right after deploying.
- Any other account gets `403 Access denied`; its tokens are discarded and no MCP grant is issued.

To reset the owner: `npx wrangler kv key delete --binding OURA_TOKENS oura:owner --remote`.

### MCP tools

Tools are shaped around the questions people ask, not around Oura's endpoints. Each one fetches and combines what it needs, interprets it (score bands, limiting factors, personal baselines, local times, human durations) and returns a compact answer (typically 1–4 KB) as both JSON text and `structuredContent` with an `outputSchema`.

| Tool | Answers |
| --- | --- |
| `get_daily_briefing` | "How am I doing today?" Readiness, last night's sleep, yesterday's activity, stress, resilience, SpO2, bedtime guidance, and metrics unusual vs the user's 28-day baseline. |
| `analyze_sleep` | Sleep over up to 31 nights (scores, what limited them, stages, HR/HRV, consistency), or one night in depth with a stage timeline and hourly HR/HRV. |
| `get_trends` | "Is my HRV improving?" Weekly/monthly averages for any of 19 metrics, compared with the previous period, judged better/worse. |
| `compare_tag_impact` | "Does alcohol hurt my sleep?" Night/morning after tagged days vs other days, with sample sizes. |
| `review_activity` | Steps, calories, intensity, workouts and sessions over up to 92 days. |
| `get_heart_rate` | Heart rate for a day or window (e.g. a workout), bucketed hourly/15min/5min, by context. |
| `get_fitness_markers` | VO2 max, cardiovascular age vs actual age, long-term resilience. |
| `check_data_status` | Why data is missing: last sync, battery, ring, Rest Mode, granted permissions. |
| `query_oura_raw` | Escape hatch: raw records for one collection (time series stripped by default). |

All tools are annotated `readOnlyHint: true`; the Oura client only issues `GET` requests to allowlisted `/v2/usercollection/...` paths. A missing Oura permission never fails a whole answer: the affected part is omitted and the result's `notes` say how to fix it.

### Dates

- Dates are the user's **local** days (`YYYY-MM-DD`), detected from the timezone offset Oura stamps on their data. A night's sleep is filed under the day it ended.
- Ranges are inclusive. Oura's `end_date` is exclusive on some endpoints, so the server requests one extra day and filters back.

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

Request scopes used by this Worker: `personal daily heartrate workout tag session spo2 heart_health stress ring_configuration` (the last three are required by the API for VO2 max/cardiovascular age, resilience, and ring/battery data).

## 2. Create the KV namespace

`wrangler.jsonc` binds two KV namespaces, `OURA_TOKENS` (Oura tokens) and `OAUTH_KV` (MCP OAuth state), and does **not** hardcode an account-specific namespace id. Wrangler and the Deploy to Cloudflare button auto-provision the namespace.

To create it yourself:

```bash
npx wrangler kv namespace create OURA_TOKENS
```

If Wrangler writes a generated `id` into `wrangler.jsonc` after deploy, that id belongs to **your** account. Do not copy someone else's id into a fork.

## 3. Set Cloudflare secrets

```bash
npx wrangler secret put OURA_CLIENT_ID
npx wrangler secret put OURA_CLIENT_SECRET
# Optional: static bearer for header-capable clients such as Claude Code
npx wrangler secret put MCP_BEARER_TOKEN
# Optional: pin the owner's Oura account id
npx wrangler secret put OURA_OWNER_ID
```

Generate the optional MCP bearer token with:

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

## 5. Connect an MCP client

**Claude.ai / Claude Desktop:** add a custom connector with URL

```text
https://<your-worker-subdomain>.workers.dev/mcp
```

Leave the OAuth client fields empty. Claude registers itself, you approve the consent page, sign in to Oura, and you're connected. The first Oura account to sign in becomes the owner (see [Who can connect](#who-can-connect)).

**Claude Code / header-capable clients:** either let the client run the same OAuth flow, or, if you set `MCP_BEARER_TOKEN`, send it directly:

```bash
claude mcp add --transport http oura https://<your-worker-subdomain>.workers.dev/mcp \
  --header "Authorization: Bearer $MCP_BEARER_TOKEN"
```

The bearer path reads the Oura tokens stored by the owner's sign-in, so complete one OAuth connection (or `/auth?token=<MCP_BEARER_TOKEN>`) first.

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

- `/mcp` accepts only access tokens issued by this Worker for its own `/mcp` resource, or the optional static bearer (timing-safe comparison).
- The consent page names the client and the redirect host, can't be framed, and its form is bound to the browser with a `__Host-` cookie; the Oura `state` exists only after consent and is browser-bound too.
- Oura tokens are stored only after the Oura account passes the owner check.
- MCP tokens, codes and secrets are stored in KV only as hashes; grant props are encrypted.
- The Oura client refuses non-GET methods and any path outside the allowlisted `/v2/usercollection/...` routes.
- Logs record event names, paths, and HTTP status codes. They never include tokens, client secrets, or Oura health payloads.

## License

MIT. See [LICENSE](LICENSE).
