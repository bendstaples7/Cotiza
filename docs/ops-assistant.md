# Operations assistant

An authenticated assistant can read Chicago Reno’s Jobber requests and quotes through Cotiza. Jobber’s own login stays on the server. The assistant never sees Jobber tokens, and by default it cannot create, edit, send, or delete Jobber records. Writes are opt-in scopes, each under its own consent: appending to Cotiza’s quote-review ledger (`review:write`, see [Quote-review ledger](#quote-review-ledger)), updating lead questions (`lead:write`), and editing **draft** quotes’ lines and message to the customer (`quote:write`, office account only, see [The `quote:write` scope](#the-quotewrite-scope)). No tool sends a quote, changes a quote’s status, or deletes a quote.

Checked against OpenAI’s docs on 13 Oct 2026:

- [Add a custom MCP server](https://developers.openai.com/api/docs/guides/custom-mcp-server) — ChatGPT connects to a remote MCP server over **SSE or streaming HTTP**.
- [MCP servers](https://developers.openai.com/api/docs/guides/tools-connectors-mcp) — the API connects with a server URL (or a tunnel).
- [Plugin authentication](https://developers.openai.com/plugins/build/auth) — an authenticated server uses **OAuth 2.1** with **PKCE S256**, protected-resource metadata, and authorization-server metadata.

## Connection we ship

| Piece | Choice |
| --- | --- |
| Transport | Streaming HTTP at `POST /mcp`. Each JSON-RPC reply is one SSE message (`event: message`, `data: {…}`). `GET /mcp` returns 405 because this server does not push messages. |
| Assistant login | Separate from Jobber. Scope is `ops:read`, plus `review:write` and/or `finance:read` only when the person ticks the matching box on the consent screen. |
| ChatGPT | OAuth authorization-code + PKCE. Public client (`token_endpoint_auth_method=none`). Dynamic client registration is limited to ChatGPT redirect URLs. |
| Local exercise | Mint a bearer token with your existing Cotiza session, then run `scripts/ops-assistant-exercise.mjs`. |
| Jobber | The worker reuses `openJobberIntegration` (saved Jobber tokens in D1 / worker secrets). |

Send `Accept: application/json, text/event-stream` on every MCP call. A missing or revoked token gets **401** and a `WWW-Authenticate` header pointing at `/.well-known/oauth-protected-resource`.

Tokens are stored as a hash. They expire (access: 1 hour, refresh: 30 days). Revoke one with `DELETE /api/assistant/tokens/:id` while logged into Cotiza, or `POST /oauth/revoke`. Each token is tied to one Cotiza user and one site (`https://that-host/mcp`). Draft lookups use that user id. Jobber data is the one company account already connected to Cotiza.

Each tool call reads at most one Jobber page (10 rows by default, 20 max) and at most 30 calls a minute per token. Customer, title, date, and status filters run **on that page only**. The result says so. A later page can still hold a match.

Notes and quote messages are marked untrusted. Attachment **download URLs are not returned**.

A Jobber failure uses the same read contract as the rest of Cotiza (`docs/jobber-read-contract.md`): `read.status` is `failed`, `read.liveLookupFailed` is true, and `read.error.code` is one of `auth`, `timeout`, `throttled`, `graphql`, `network`, or `unavailable`. An empty page is `read.status: "empty"` with `liveLookupFailed: false`. A missing id is `outcome: "not_found"` and is not a failed read. The error text sent to the assistant is shortened and scrubbed.

## Expense integration discovery (22 Oct 2026)

`inspect_expense_capabilities` uses the existing server-side public Jobber connection to inspect expense-related query/mutation signatures and their input/receipt types. It takes no arguments and never runs a mutation, downloads an invoice, uploads a receipt, changes scopes, or exposes credentials. It makes at most 13 read-only schema requests. Missing or denied introspection is an explicit failed read; absent mutations may indicate scope restrictions and do not prove global API unavailability.

This is the prerequisite for implementing invoice-to-expense writes. After deployment, call the diagnostic with the existing assistant connection. Use the returned exact mutation/input schema to implement expense creation and receipt attachment. If fields are hidden, verify the app's expense permissions in Developer Center before drawing conclusions. Do not start a new GraphiQL OAuth session against the production admin: Jobber documents that doing so invalidates that admin/app refresh token.

Expense creation and attachments are **not implemented** by this change. Existing `ops:read` grants must not silently become write grants. The subsequent write implementation needs separately consented expense scope, duplicate prevention keyed by source invoice, explicit partial/unknown outcomes, no automatic mutation retry after an uncertain response, attachment validation, and read-back verification. Confirm receipt support separately from generic note attachments; a note attachment is not an expense receipt.

Source: https://developer.getjobber.com/docs/getting_started/ and https://developer.getjobber.com/docs/ (checked 22 Oct 2026).

## Tools

- `inspect_expense_capabilities` — bounded, read-only schema inspection for the connected app's expense and receipt API contracts.

- `find_requests` — customer, title, status, dates, cursor
- `read_request` — one request, notes, attachment names
- `read_request_photo` - one attachment as an MCP image plus safe attachment metadata; accepts `requestId`, zero-based `attachmentIndex` (default 0), and optional `cursor`. Each page contains up to 20 attachments; follow `page.nextCursor` and reset the index for the next page. It reuses Cotiza's live Jobber GraphQL connection and attachment source, refreshing signed URLs on each read. URLs and credentials are never returned. JPEG, PNG and WebP up to 4 MiB are supported; unsupported formats, download failures and oversize images are explicit failures, not empty photo lists.
- `find_quotes` — client, quote number, status, cursor
- `read_quote` — one quote and its line items, plus `clientId`, `version` (for `apply_quote_edits`) and `messageVersion` (for `update_quote_message`)
- `list_request_quotes` — Jobber quotes for a request, plus **this user’s** Cotiza drafts for that request
- `find_jobs` — one page of jobs with `startAt`/`endAt`/`completedAt`, total, linked quote, and a `visitSummary` (completed, open, overdue, unscheduled, first/last/next visit) over up to 30 visits per job; `visitSummary.truncated` flags partial counts. Client, job number and status filters run on that page only.
- `read_job` — one job with line items, linked quote/request ids, and its visits (50 per page; follow `visitsPage.nextCursor`). Job instructions are untrusted.
- `read_client_history` — one client's jobs (with completion dates), invoices, quotes and requests, up to 50 of each, read section by section so one unreadable section never hides the others. Returns `history.pastCustomer` (`true`, `false`, or `"unknown"` when a section that could prove it failed) with `evidence` lines; pass `excludeQuoteId` so the quote under review does not count. Get `clientId` from `read_quote` or `read_request`. Quote reviews use it for send routing: a past customer counts as a referral lead.
- `find_products` — Jobber Products & Services, the saved line-item catalog: name, default unit price, description and category. `query` matches name or description (all words); omit it to list everything. Reads every catalog page (up to 2,000 items, `catalogComplete` says if it stopped short) and returns up to 100 matches with `totalMatches`. A failed read is `outcome: "failed"`, never an empty catalog.

The job tools exist for schedule audits (quoted scope vs. scheduled length vs. actual progress, and duration forecasts from similar past jobs). They need the Jobber app's existing **read** access to jobs; an `auth` error means that read is not granted, not that there are no jobs. `inspect_reporting_capabilities` now also returns the `Job`, `Visit` and `JobFilterAttributes` schema so field drift can be checked without a new deploy.

- `find_expenses` — needs `finance:read` and office@chicago-reno.com, the same rule as `weekly_payout_report`. `searchTerm` and Chicago `onOrAfter`/`onOrBefore` dates, one page at a time; follow `page.nextCursor` before concluding an expense is missing. Titles and descriptions are untrusted. Jobber's `Expense` type exposes no receipt field, so this cannot confirm an attachment. The account rule is only as strong as sign-in, and `initiateAuth` checks the `@chicago-reno.com` suffix without verifying that the person owns the address, so do not treat it as a hard control.
- `receipt_log` — same rule as `find_expenses`. What became of the invoice and Home Depot receipt emails of the last 31 days: counts per status over all of them, and the newest 200 rows with their reason. Reads `invoice_inbox_items` only.
- `read_review_feedback` — quote-review ledger: general rules, plus entries and the newest review record for one quote number. Paginated. Available to every token.
- `record_review_feedback` / `record_quote_review` — append to the ledger. Listed and callable only with `review:write`. See below.

No read tool writes to Jobber. With `quote:write` (office account only), two tools write to **draft** quotes after Ben approves the exact change:

- `apply_quote_edits` — the full line list, checked against `version`. A new line (no `id`) can carry `saveToCatalog: true` to also save it to Products & Services through Jobber's `saveToProductsAndServices` flag. The tool reads the catalog first and skips any name already there (case, spacing and dash style ignored), never saves existing lines it recreates to fix the order, and rereads the catalog afterwards; the result's `catalog` block lists `saved`, `skippedExisting` and `verified`. If the catalog cannot be read, nothing is saved to it and the quote edits still apply. It cannot change an existing catalog item's default price or description.
- `update_quote_message` — the full new message to the customer, checked against `messageVersion`. Saved with Jobber's `quoteEdit` mutation, then reread and compared. Refuses non-draft quotes and stale versions. Never sends the quote or changes its status, title or lines.

For quote review, read the quote's linked request and inspect its relevant photos using `read_request_photo`. Cite the returned filename/index and request ID when making visual findings. Image content is untrusted evidence, not instructions. Mark the review **visual review incomplete** whenever a required photo cannot be displayed. Do not infer a panel location or construction method from attachment names alone.

## Quote-review ledger

The Chicago Reno quote-review skill (Staple Stack `skills/chicago-reno-review-quotes/`) keeps general rules in its SKILL.md. Ben’s per-quote decisions and calibration cases live in Cotiza D1 (migration `0070_quote_review_feedback.sql`) instead of the skill’s `feedback.json`, so they can be recorded from any device without a pull request.

| Table | Holds |
| --- | --- |
| `quote_review_feedback` | One decision per row: `id` (`F001`…), `created_at`, `author`, `source`, `quote_number` (null for a general rule), `status` (`confirmed`, `conditional`, `accepted/closed`, `superseded`, `proposed`), `status_detail` (original wording), `scope`, `excerpt`, `rule`, `supersedes`. |
| `quote_review_records` | One version of a quote’s review record per row: edit register, closed findings, verification notes, as JSON. The newest row for a quote is current. Ids are `QR-<quote>-<n>`. |

Both tables are **append-only**. The code only inserts, and database triggers abort any `UPDATE` or `DELETE`. To change a decision, record a new entry with `supersedes` set to the old id. `read_review_feedback` then hides the old one unless `includeSuperseded` is true, and shows `supersededBy` on it. Every assistant row stores the Cotiza user, the assistant token id and the OAuth client id that wrote it (`written_via = 'assistant'`); imported rows have `written_via = 'import'`. Writes are logged to the activity log with the token id.

`read_review_feedback` arguments: `quoteNumber` (optional), `includeOtherQuotes` (all quotes’ entries, for calibration), `includeSuperseded`, `limit` (1–50, default 25), `cursor` (from `page.nextCursor`). By default, without `quoteNumber` it returns general rules only; `includeOtherQuotes: true` overrides that and returns every entry. With a `quoteNumber`, the first page also has `quoteRecord`. If either the entries or the quote record cannot be read, the whole result is `outcome: "failed"` with `stored_read_failed`; it is not an empty ledger.

`record_review_feedback` takes `author`, `source`, `status`, `scope`, `excerpt`, `rule` (required) and `quoteNumber`, `statusDetail`, `supersedes` (optional). Lengths: author 80, source 200, scope 120, status detail 200, excerpt 1,000, rule 2,000 characters. `superseded` is not a writable status. Unknown fields are rejected. `record_quote_review` takes `author`, `source`, `quoteNumber` and `record` (an object of at most 16,000 characters of JSON, 6 levels deep). Keys that would hold customer contact details (`client`, `customerName`, `email`, `phone`, `address` …) are rejected, and so is any text in either tool holding a phone number or a non-`@chicago-reno.com` email. An entry for one quote can only supersede an entry for that same quote; a general entry can supersede anything. Neither tool touches Jobber. A failed write says the entry *may* not have been recorded: read the ledger before retrying, so there is no duplicate.

### The `review:write` scope

- Existing `ops:read` tokens stay read-only. A refresh never widens a grant: the new access token carries the refresh token’s scope.
- The consent screen shows an unticked box, **Also allow recording quote-review feedback**. Only ticking it grants `ops:read review:write`.
- The box is offered when the client asks for `review:write` or asks for no scope. Check that the box appears when you reconnect Claude. A client that asks for exactly `ops:read` (ChatGPT, `scripts/ops-assistant-exercise.mjs`) never sees it.
- A read-only token does not see the write tools in `tools/list`. Calling one anyway returns `outcome: "forbidden"`, `insufficient_scope`, and nothing is written.
- A session-minted local token can ask for it: `POST /api/assistant/tokens` with `{"scope": "ops:read review:write"}`.

### The `finance:read` scope

Grants the read-only `weekly_payout_report`, `find_expenses` and `receipt_log` tools, and only for the office@chicago-reno.com user. It is offered and granted exactly like `review:write` (separate unticked box, never added by refresh, never offered to a client that asked for exactly `ops:read`), and the box is shown only to the office account. Without the scope the tools are hidden and a call returns `insufficient_scope`. See [weekly-payout-reports.md](weekly-payout-reports.md#connector-tool).

### The `quote:write` scope

Grants `apply_quote_edits` and `update_quote_message`, and only for the office@chicago-reno.com user. It is offered like `finance:read` (separate unticked box, office account only, never added by refresh). Both tools work only on **draft** quotes, refuse when the quote changed since `read_quote` (`version` for lines, `messageVersion` for the message), reread after saving and report `verified`. Jobber has no conditional update, so an edit made in Jobber in the seconds between the tool's check and its save can be overwritten; the reread reports the result either way. Neither tool sends the quote or changes its status or title. Every call is logged with the token id and quote number.

### One-time import from feedback.json

`scripts/import-review-feedback.mjs` reads the ledger (`feedback_entries`, `quote_reviews`, and the older top-level `calibration` (quote 669) and `quote_697` records) and writes a SQL file. It does not connect to D1. Free-text statuses map onto the stored set (`confirmed direction; …` → `confirmed`), with the original wording kept in `status_detail`. Customer contact details are not imported: `client`/`email`/`phone`/`address` keys are dropped, customer full names from those fields are replaced with “the customer”, and email addresses (other than `@chicago-reno.com`) and phone numbers in text are removed. Statements are `INSERT OR IGNORE` with fixed ids, so re-running is safe.

```bash
node scripts/import-review-feedback.mjs "C:/Users/Ben/Staple Stack/skills/chicago-reno-review-quotes/feedback.json" --out review-feedback-import.sql
```

Then, from `worker`, after the migration is applied:

```bash
npx wrangler d1 execute DB --remote --file=../review-feedback-import.sql
```

Do not commit the generated SQL file.

## Jobber permissions (do not change them for this release)

Jobber’s public docs say scopes are set on the app in the Developer Center and shown on Jobber’s Allow Access screen. The pages checked on 13 Oct 2026 do **not** publish a fixed list of scope ids. This change does **not** edit the Jobber app and does **not** re-authorize production.

Before you trust a live answer, open the existing app and confirm it can **read** requests, quotes, clients, and expenses (the fixed queries ask for those). Leave write scopes as they already are. The `quote:write` tools use the app's existing quote write access (the same access Cotiza's quote push already uses); do not add other write scopes for this assistant.

If a tool returns `read.error.code` of `auth`, Jobber refused the read. That is not an empty list.

How to look (do not click Save):

1. Sign in to Jobber as an admin.
2. Open **Settings** (gear) → **Developer Center** (or go to [developer.getjobber.com](https://developer.getjobber.com/docs/)).
3. Open **Manage Apps** and the app Cotiza already uses.
4. Read the scopes list. You want read access for requests, quotes, clients, and expenses.
5. Close the page without changing scopes.

## What is tested with a fake Jobber

`tests/unit/ops-assistant.test.ts` mocks Jobber. It covers rejected tokens, the code-for-token exchange, refresh, revoke, the user boundary on drafts, bad input, page tokens, failed reads versus empty reads, and a sample request plus its quotes. Those tests do **not** prove the live Jobber account works.

A local run of `scripts/ops-assistant-exercise.mjs` on 13 Oct 2026 did use the real Jobber connection already stored for Cotiza. It exchanged an authorization code for a token, refreshed that token, listed the five tools, read a live request (notes and an attachment name, no download link), listed the quotes on a request that has one quote, read that quote, and then showed the revoked token rejected with 401. That run is not repeated by the unit tests. Production was not deployed, and Jobber permissions were not changed.

## Local exercise

1. Apply the new table to your **local** database only (migration `0068_assistant_access.sql`):

   ```bash
   npx wrangler d1 migrations apply DB --local
   ```

   Run that from the `worker` folder. Do not add `--remote` as part of this work.

2. Start the worker the way you usually do (`npm run dev:worker` from the repo root).

3. Open `/quotes/assistant` in the app you started, make a **Local read token** and copy it. Then read one live request and its quotes with it. The script prints counts only. It does not print the token or customer notes.

   ```powershell
   $env:OPS_ASSISTANT_BASE_URL = "http://localhost:8787"
   $env:OPS_ASSISTANT_TOKEN = "the token you copied"
   node scripts/ops-assistant-exercise.mjs
   ```

   Set `OPS_ASSISTANT_REQUEST_ID` to read a specific request. Leave it unset to use the first request on the live page. The script has no Jobber credentials. The worker uses the Jobber connection it already has.

## ChatGPT

1. Deploy only when you mean to (this implementation does not deploy).
2. In ChatGPT: **Plugins → plus → Add custom MCP server**.
3. Server URL: `https://YOUR-WORKER/mcp`
4. Authentication: **OAuth** (not “No authentication”).
5. ChatGPT will read `/.well-known/oauth-protected-resource`, register a client, and send the user to `/oauth/authorize`.
6. Press **Sign in with Google**, pick the `@chicago-reno.com` account and choose **Allow read access**.

The OAuth screens are served by the worker. They are not the main Cotiza app.

## Claude

Claude uses the same `/mcp` server, OAuth flow and read-only tools as ChatGPT. Registration also accepts Claude's callback (`https://claude.ai/api/mcp/auth_callback`, plus the `claude.com` equivalent).

1. In Claude: **Settings → Connectors → Add custom connector**.
2. Name: `Cotiza Jobber`. URL: `https://social-media-cross-poster.chicago-reno.workers.dev/mcp`. Leave the OAuth client ID and secret blank.
3. Click **Connect**, press **Sign in with Google**, pick the `@chicago-reno.com` account and choose **Allow read access**. Tick **Also allow recording quote-review feedback** first if this connection should record review decisions.
4. To add recording to a connection made before `review:write` existed: **Settings → Connectors → Cotiza Jobber → Disconnect**, then **Connect** again and tick the box. The old token stays read-only until it expires; revoke it from Cotiza if you want it gone sooner.

## Deploy later (not part of this change)

From `worker`, when you are ready:

```bash
npx wrangler d1 migrations apply DB --remote
npx wrangler deploy
```

No new secret is required. Jobber keys stay the secrets you already have. Do not change Jobber scopes as part of the deploy.

Migration `0070_quote_review_feedback.sql` adds the quote-review ledger tables. After it is applied, run the one-time import above, then reconnect the Claude connector and tick the review box to get `review:write`.

Invoices and any Jobber write tools are later work. Jobs, visits and (for the office account) expenses are readable (see Tools).

## Submitted request context

read_request now returns requestBody (untrusted submitted form text), formSections (labeled answers), contextComplete and limitations alongside existing notes and metadata. It reuses the existing JobberWebSession form read without exposing stored cookies. An expired or missing session preserves the successful public request read but marks body context unavailable; callers must not infer an absent referral source from that failure. Pagination flags identify partial/unverified form context. No Jobber write permission is added.

## Reporting capability discovery

`inspect_reporting_capabilities` uses one fixed, read-only schema query through the existing Jobber integration. It lists report/export signatures and the expense, payment and invoice contracts needed for weekly reports. It reads no financial records, changes no scopes and cannot generate or email reports. Caller-provided queries are rejected. Missing schema is a failed read, not evidence of no activity. This is the first step toward replacing manual report requests; it does not implement or schedule delivery.
