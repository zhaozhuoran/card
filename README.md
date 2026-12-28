# Card

[简体中文](README.zh-CN.md) · [AGPL-3.0-only](LICENSE)

Card is a self-hosted, single-owner study archive. Save complete questions with their original files, keep human and AI annotations separate, and find past work by text, topic or image. A versioned REST API and a private Model Context Protocol (MCP) adapter share the same data and access rules.

## How it works

- A Cloudflare Worker authenticates requests. D1 stores cards, revisions, read events, evidence links and a transactional outbox. Deletion is reversible. The first configured owner is pinned in D1.
- Uploads pass through R2 staging. Queue consumers verify files and archive them to OneDrive. Scheduled jobs reconcile pending work, create backups and verify recovery data.
- Full-text search uses SQLite FTS. Hybrid search combines lexical results with text and visual Vectorize indexes. Deep search can rerank five candidates. Use fast search to skip reranking and list operations for exhaustive results.
- Insights reports activity, measured usage and estimated costs. Sending content to embedding and reranking services can disclose text and images to those providers. Review their data policies before importing material.

## Local verification

Use Node.js 26 and npm. The test suite runs local workerd instances and needs loopback access. No cloud credentials are needed.

```sh
npm ci
npm run validate
npx wrangler d1 migrations apply DB --local --config wrangler.example.toml
```

Validation checks formatting, both TypeScript projects, the generated MCP contract, tests, the Site bundle and a Worker dry-run. After changing tool schemas or [instructions](scripts/instructions.txt), regenerate the contract with `node scripts/contract.ts`.

## Self-hosting

1. Copy [wrangler.example.toml](wrangler.example.toml) to ignored `wrangler.toml`. Select your Cloudflare account, Worker name, custom domain and a distinct rate-limit namespace. Use dedicated resources for each owner. Never reuse a database by changing its owner setting.
2. Create a D1 database and R2 bucket. Set their names and the database ID. Create two **1536-dimensional cosine** Vectorize indexes, each with a string metadata index on `subject` before ingestion. Create the five queues listed under producers, including both dead-letter queues. Match consumer names, dead-letter targets and `TELEMETRY_QUEUE` to the producers. Keep binding names unchanged.
3. Register a Microsoft application for personal accounts with a Web redirect at `https://<worker-domain>/oauth/onedrive/callback`. Match `MICROSOFT_REDIRECT_URI` exactly. Grant delegated User.Read and Files.ReadWrite with offline access. Choose a dedicated `ONEDRIVE_ROOT_PATH`.
4. Set `EMBEDDING_BASE_URL` to an HTTPS API base supporting OpenRouter-style embeddings and chat completions. Keep the configured Gemini embedding model and dimensions. Check multimodal inputs, provider routing, tier and receipt fields against `RERANK`. Leave `FILE_HOSTS` empty unless external download hosts are explicitly trusted.
5. Configure the private Site below to obtain the owner ID. Set every Worker secret listed in [the template](.dev.vars.example) except the redirect URI, which is a configuration variable. Use `npx wrangler secret put NAME --config wrangler.toml` for each name in `secrets.required`. Generate independent API and Site bearer tokens and a separate 32-byte OneDrive encryption key (run `openssl rand -hex 32` separately for each). Save the key securely for recovery. Supply Microsoft credentials and the provider API key. Keep local values only in ignored `.dev.vars`. Leave test authentication unset.
6. Review the selected account and bindings. `npm run deploy` **changes remote resources**. It locks releases, applies pending D1 migrations, verifies the schema, publishes and checks `/health`. The scheduled provider probe updates the health response’s `embeddings` flag. Verify a REST read with `GET /v1/subjects` and `Authorization: Bearer <API_TOKEN>`.

## Private MCP

Build with `npm run build:site` and import `chatgpt-site/dist` into your private Site. Set `CARD_SITE_PROJECT_ID` at build time if your host requires it. Use a trusted host that strips incoming identity headers and injects the authenticated `oai-authenticated-user-id`. Never expose the adapter directly to untrusted callers.

Open the signed-in Site root and use its exact ID as the Worker's single `OWNER_ALLOWLIST` value. Set the Site's runtime `CARD_API_ORIGIN` to the Worker HTTPS origin without a trailing slash and give it the matching `SITES_TOKEN`. Connect the client to the Site's `/mcp` endpoint. Check `tools/list` and call `get_subjects`. The adapter forwards authenticated calls to the Worker's internal `POST /v1/mcp`.

Run `onedrive_connect`, complete Microsoft sign-in, inspect `onedrive_status` and explicitly approve the account before `onedrive_confirm`. Reuse a request ID only for identical retries.

## License

Copyright © 2026 zhaozhuoran. Distributed under [AGPL-3.0-only](LICENSE). See [third-party notices](THIRD_PARTY_NOTICES.md). When running a modified version over a network, prominently offer its users the corresponding source under section 13.
