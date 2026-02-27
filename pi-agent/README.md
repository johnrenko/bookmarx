# Bookmark Planner for X (Twitter)

This tool scans your **new bookmarks since the last run** and builds a reading plan ordered by:

- importance
- estimated read length
- content type (article / thread / video / image / etc.)

Outputs:

- Markdown plan (`plans/*.md`)
- JSON plan (`plans/*.json`)

---

## 1) Requirements

- Node.js 20+
- X API user token with scopes:
  - `bookmark.read`
  - `tweet.read`
  - `users.read`

> Bookmark access requires user-context auth.

---

## 2) Setup

From `pi-agent/`:

```bash
cp .env.example .env
```

Set at least:

```env
X_ACCESS_TOKEN=...
```

Optional:

```env
X_USER_ID=...
```

If `X_USER_ID` is not set, the script resolves it via `/2/users/me`.

---

## 3) CLI mode

Run once from terminal:

```bash
npm run plan
```

Useful overrides:

```bash
npm run plan -- --sort=importance --session-minutes=25 --max-new-bookmarks=150
```

Supported options:

- `--sort=balanced|importance|length|type`
- `--session-minutes=30`
- `--max-new-bookmarks=300`
- `--remember-count=30`
- `--state-path=.data/bookmark-planner-state.json`
- `--output-dir=plans`
- `--dry-run`

---

## 4) API mode (`/api/plan-bookmarks`)

Start server:

```bash
npm run serve
```

Default server config from `.env`:

```env
HOST=0.0.0.0
PORT=8787
PLAN_API_KEY=change-me
CORS_ORIGIN=*
```

### Trigger plan generation

```bash
curl -X POST "http://localhost:8787/api/plan-bookmarks" \
  -H "Content-Type: application/json" \
  -H "x-api-key: change-me" \
  -d '{
    "sort": "balanced",
    "sessionMinutes": 30,
    "maxNewBookmarks": 200,
    "dryRun": false
  }'
```

### Health check

```bash
curl "http://localhost:8787/health"
```

The endpoint returns a small JSON summary including generated file paths.

---

## 5) Cron trigger example

Run every 2 hours:

```cron
0 */2 * * * curl -s -X POST "http://localhost:8787/api/plan-bookmarks" \
  -H "x-api-key: change-me" \
  -H "Content-Type: application/json" \
  -d '{"sort":"balanced"}' >/tmp/bookmark-planner.log 2>&1
```

---

## 6) Files generated

- `plans/bookmark-plan-<timestamp>.md`
- `plans/bookmark-plan-<timestamp>.json`
- `.data/bookmark-planner-state.json`

State stores recently seen bookmark IDs so each run processes only new bookmarks.
