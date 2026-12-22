# Ridgeline Quote Approvals

Takes draft quotes, prices them, checks stock, and sends each one straight to the right approver. It never writes to SAP or the reporting database, and no quote is approved without a person.

## Repository

https://github.com/Michael-Stn/fde-challenge

## How to Run

You need Node 24+ and Python 3.9+ (for the stock mock). Run every command from `quote-approval-service/`, and keep `data-pack_platform/` next to it. File paths below start from `quote-approval-service/`.

```bash
cd quote-approval-service
npm install
npm run process        # processes the 10 drafts, writes ../outputs/routing_results.json
npm run start:sample   # starts the API on http://127.0.0.1:3000, at the sample date and time
npm test               # runs the tests
npm run typecheck      # optional, prints no errors when everything is fine
```

**Process the drafts.** This command starts and stops the stock mock itself. Quotes are saved in `data/quotes.db`, and drafts already there are not evaluated again. For a clean run, use another database: `DB_PATH=data/test.db npm run process`.

**Tests.** They need `data-pack_platform/`, but not the API, the mock or Python. They finish in a few seconds and never touch `data/` or `../outputs/`. Every test should pass (the counts grow as tests are added):

```
 Test Files  14 passed (14)
      Tests  190 passed (190)
```

If one fails, its name and the expected and actual values are printed. To list every test by name, run `npm test -- --reporter=verbose`. To run one file, run `npm test -- tests/pricing.test.ts`.

**API.** Every request except `/health` and `/metrics` needs an `X-User-Id` header with an ID from `approvers.csv`.

| Request | What it does |
|---|---|
| `GET /quotes` | Lists quotes, longest wait first. Filters: `?status=pending_final`, `?assigned_to=U01` |
| `GET /quotes/:id` | One quote with its audit log |
| `POST /quotes/:id/approve` | Body: `{"version": 1, "note": "..."}`. The note is required the first time a specialist approves a quote with flags |
| `POST /quotes/:id/reject` | Body: `{"version": 1, "note": "..."}`. The note is always required |
| `POST /quotes/:id/mark-uploaded` | Specialist only, after entering an approved quote in SAP. Body: `{"version": 3, "note": "SAP number"}`. The note is optional |
| `PATCH /quotes/:id` | STUB: always returns 501 |
| `GET /health` | `ok`, `degraded` (old export or late refresh), or `down` with a 503 |
| `GET /metrics` | Metrics in Prometheus format |

```bash
curl -X POST http://127.0.0.1:3000/quotes/DQ-24102/approve \
  -H "X-User-Id: U01" -H "Content-Type: application/json" -d '{"version": 1}'
```

**Settings.** All are optional, and none is a secret. `npm run process` also reads them from a `.env` file (copy `.env.example`). The server commands only read them from the shell.

| Variable | Default |
|---|---|
| `DATA_PACK_DIR` | `../data-pack_platform` |
| `DB_PATH` | `data/quotes.db` |
| `APP_NOW` | `2026-10-12T09:30:00-05:00` for `process` and `start:sample`, real time for `npm start` |
| `STOCK_API_URL` | `process` starts the mock. The server uses `http://localhost:8080` |
| `HOST`, `PORT` | `127.0.0.1`, `3000` |
| `MOCK_FAILURE_RATE` | `0.1`. Use `1` with a new `DB_PATH` to see the stock API fail every time |
| `MOCK_LATENCY_MS` | `150` |

## Approach

- **Pricing** (`src/pricing.ts`): uses the contract price if it is valid today, otherwise the list price. An expired contract is flagged. The effective discount is always measured against list price and never rounded before comparing. If one line cannot be priced, the quote has no total, because a partial total could pick the wrong approver.
- **Stock checks** (`src/stockClient.ts`, `src/flags.ts`): one call covers all the parts in a quote. Parts that are missing, out of stock or have an old reading are flagged for the specialist.
- **Routing** (`src/approvalLevel.ts`, `src/approverResolver.ts`): the regional manager or VP decides first, and a specialist always gives the final approval. If a quote that needs a manager or VP has data problems, a specialist confirms the data before it is routed.
- **Where the rules live:** every threshold from `approval_rules.md` is in `config/rules.json`. People, regions, backups and absences come from `approvers.csv`.
- **Stubbed** (`src/stubs.ts`): quote editing (`PATCH /quotes/:id` returns 501) and customer email. The stock API is the local mock.
- **SAP is manual:** a specialist enters each approved quote in SAP, then marks it as uploaded here.

**The decision that matters most: "which level is needed" and "who covers that level today" are separate functions.** Thresholds and people change for different reasons. Keeping them apart lets the service send a quote to the backup without touching the policy, so an absent approver does not leave it waiting. That wait is the problem this service exists to fix.

## Reliability

- **Stock API retries:** each call has a 2-second timeout and up to 4 attempts, with a growing delay that respects `retry_after_seconds`. It retries 429, 500, 502, 503, 504, timeouts and dropped connections. It does not retry other errors, such as a 404, because the answer would be the same.
- **Unavailable data:** if stock cannot be read, the quote is flagged "stock unavailable" and processing continues.
- **Stale data:** stock readings over 24 hours old and exports over 36 hours old are flagged. Data is never guessed.
- **Duplicates:** the same RFQ with the same lines within 24 hours is marked as a duplicate and creates no second approval request. One agreed exception: after a rejection, the same lines with a different discount are a new quote.
- **Roles:** only the assigned manager or VP can decide at their step, and only a specialist can confirm data, give the final approval or mark a quote as uploaded. Anyone else gets a 403.
- **Old or double approvals:** each quote has a version number, and an approval for an old version gets a 409. The quote is also priced again before an approval counts. If the numbers changed, it is routed again.
- **Audit log:** every action records who, what, when, and the status before and after. The database refuses changes to the log.

## Production

```mermaid
flowchart TD
    draft["Draft quote<br/>(extraction team)"] --> evaluate["Price, check stock,<br/>flag problems"]
    export[("Nightly export<br/>read only")] --> evaluate
    stock["Stock API<br/>(local mock)"] --> evaluate

    evaluate --> dup{"Duplicate within<br/>24 hours?"}
    dup -- yes --> duplicate(["duplicate<br/>no approval request"])
    dup -- no --> level{"Level needed?"}

    level -- "price unknown" --> check
    level -- "15% or less and<br/>under $25,000" --> final
    level -- "over 15%, or<br/>$25,000 or more" --> flags{"Blocking flags?"}
    flags -- yes --> check["pending_data_check<br/>specialist confirms the data"]
    flags -- no --> manager["pending_manager<br/>regional manager, or VP over 25%<br/>(backup if out of office)"]
    check --> manager
    manager --> final["pending_final<br/>specialist signs off"]
    final --> approved["approved<br/>list of quotes to enter in SAP"]
    approved -.-> email["Customer email<br/>STUB"]
    approved --> upload["Specialist enters the quote<br/>in SAP by hand"]
    upload --> uploaded(["uploaded<br/>marked by the specialist"])

    check -- reject --> rejected(["rejected"])
    manager -- reject --> rejected
    final -- reject --> rejected
```

- **Sign-in:** `X-User-Id` is not authentication. Put real sign-in in front of the service before it accepts anything but local connections.
- **Notifications:** approvers must check their queue today. Alerting them is the first thing to add, because the wait may not drop much without it.
- **Receiving drafts:** drafts only enter through `npm run process`. The extraction team needs a route to send them.
- **Stock:** test against the real API, and check stock again at approval. Only prices are checked again now.
- **Monitoring:** `GET /health` and `GET /metrics` (Prometheus format) exist, but nothing collects them yet. The main number is `quote_approval_wait_seconds` for `pending_manager`.
- **Alerts to agree with Ridgeline:** a quote waiting over 2 hours for a manager or VP, nobody available to approve, an export over 24 hours old, or a refresh that stopped.
- **Logs:** one JSON object per line, with quote and user IDs but no names, prices or notes.
