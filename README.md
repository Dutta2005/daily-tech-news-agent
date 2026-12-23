# Daily Tech News Agent

An automated AI-powered agent that fetches, filters, and summarizes the top tech news daily — delivered straight to your inbox.

**Stack:** Node.js · Vercel AI SDK · Gemini / OpenRouter · Resend · NeonDB (PostgreSQL) · GitHub Actions

---

## Project Structure

```
daily-tech-news-agent/
├── .github/
│   └── workflows/
│       └── cron.yml          # Daily digest and hourly delivery recovery
├── src/
│   ├── db/
│   │   └── dbService.js      # NeonDB/PostgreSQL — deduplication + persistence
│   ├── services/
│   │   ├── newsFetcher.js    # RSS + HackerNews API + Reddit API
│   │   ├── aiService.js      # Vercel AI SDK — filter + summarize
│   │   ├── emailService.js   # Resend — send HTML email
│   │   └── formatter.js      # HTML + plaintext email template
│   ├── utils/
│   │   ├── logger.js         # Structured logger
│   │   ├── retry.js          # Exponential backoff retry
│   │   └── scorer.js         # Pre-AI scoring algorithm
│   └── worker.js             # Entry point — orchestrates all steps
├── .env.example
└── package.json
```

---

## Quick Setup

### 1. Clone & Install

```bash
git clone https://github.com/Dutta2005/daily-tech-news-agent
cd daily-tech-news-agent
npm install
```

### 2. Set Up Environment

```bash
cp .env.example .env
# Edit .env with your actual keys
```

### 3. Set Up Database (NeonDB)

1. Go to [https://neon.com/](https://neon.com) and create a free project
2. Copy the **PostgreSQL connection string** into `DB_URL` in your `.env`
3. The agent auto-creates the `articles` table on first run — no migrations needed

### 4. Set Up AI Provider

**Option A — Gemini (Free tier, recommended):**

```env
AI_PROVIDER=gemini
AI_API_KEY=your_gemini_api_key   # from https://aistudio.google.com/
GEMINI_MODEL=gemini-1.5-flash    # or gemini-1.5-pro
```

**Option B — OpenRouter (access to many free models):**

```env
AI_PROVIDER=openrouter
AI_API_KEY=your_openrouter_key   # from https://openrouter.ai/
OPENROUTER_MODEL=openrouter/free # automatically switch to the all available free models in openrouter
```

> **Switching providers:** Just change `AI_PROVIDER` in `.env`. No code changes needed.

### 5. Set Up Resend (Email)

1. Sign up at [https://resend.com](https://resend.com) (free tier: 3,000 emails/month)
2. Verify your sending domain
3. Create an API key and set `RESEND_API_KEY`, `EMAIL_FROM`, `EMAIL_TO` in `.env`

### 6. Test Locally

```bash
node src/worker.js
```

Expected output:

```
[2025-...] [INFO] Step 1/8 — Initializing database
[2025-...] [INFO] Step 2/8 — Fetching news from all sources
[2025-...] [INFO] Fetched 142 raw articles
[2025-...] [INFO] 98 fresh articles after dedup
...
[2025-...] [INFO] ✅ Run complete in 18.4s — 10 stories sent
```

---

## GitHub Actions Setup

### Add Secrets

Go to **Settings → Secrets and variables → Actions → New repository secret** and add:

| Secret Name      | Value                    |
| ---------------- | ------------------------ |
| `AI_PROVIDER`    | `gemini` or `openrouter` |
| `AI_API_KEY`     | Your API key             |
| `RESEND_API_KEY` | Your Resend key          |
| `EMAIL_FROM`     | `news@yourdomain.com`    |
| `EMAIL_TO`       | Your email address       |
| `DB_URL`         | NeonDB connection string |

### Optional Variables (Settings → Variables)

| Variable                | Default | Description                |
| ----------------------- | ------- | -------------------------- |
| `TOP_ARTICLES_COUNT`    | `10`    | Number of stories in email |
| `MAX_ARTICLE_AGE_HOURS` | `25`    | Max article age to include |

### Schedule

The workflow prepares the digest daily at **07:11 UTC** and dispatches it immediately. A recovery run at minute **41** of each hour retries pending deliveries. To change the daily schedule, update both its cron entry and the prepare step's condition in `.github/workflows/cron.yml`.

The **Daily Digest Monitor** is scheduled for **17:35 UTC (11:05 p.m. IST)**. It checks Neon for a Resend acceptance or a recorded day with no new articles. An outcome recorded after the **08:26 UTC (1:56 p.m. IST)** target logs a warning and passes the check. If the outcome is still outstanding when the monitor runs at or after **17:30 UTC (11:00 p.m. IST)**, the check fails. GitHub uses the scheduled workflow's associated account and its Actions notification settings. [GitHub Actions notification settings](https://docs.github.com/en/subscriptions-and-notifications/how-tos/managing-github-actions-notifications)

### Manual Trigger

You can trigger the agent manually from **Actions → Daily Tech News Agent → Run workflow**.
Preparation is limited to one digest per UTC date and destination. For delivery recovery alone, run `node src/worker.js --dispatch-only`.
To check today's outcome, run the **Daily Digest Monitor** workflow manually or run `node src/worker.js --check-delivery` with `DB_URL` and `EMAIL_TO`.

---

## Architecture Flow

```
Daily preparation
  Fetch RSS, Hacker News, and GitHub Trending
    → Deduplicate and rank articles
    → Summarize with AI or fall back to the ranked source descriptions
    → Store the rendered email and its article list in the Neon outbox

Immediate dispatch and hourly recovery
  Claim a pending outbox row
    → Send the saved payload to Resend with the digest ID as the idempotency key
    → Record provider acceptance and update article history in one database operation
```

The worker creates `digest_outbox` at startup alongside the existing article table. Outbox rows enter `needs_review` 23 hours after the first attempt if the worker still lacks a recorded acceptance. Check the Resend dashboard before replaying such a digest because Resend expires idempotency keys after 24 hours.

---

## Customization

### Add More RSS Sources

In `src/services/newsFetcher.js`, add to `RSS_SOURCES`:

```js
{ name: 'Wired', url: 'https://www.wired.com/feed/rss' },
{ name: 'MIT Tech Review', url: 'https://www.technologyreview.com/feed/' },
```

### Change AI Priorities

In `src/services/aiService.js`, edit the prompt inside `buildPrompt()`:

```
Prioritize in this order: Security > Cloud Infrastructure > AI
```

### Adjust Scoring Weights

In `src/utils/scorer.js`, tune `KEYWORD_WEIGHTS` to match your interests.

---

## Database Schema

```sql
CREATE TABLE articles (
  id           SERIAL PRIMARY KEY,
  title        TEXT        NOT NULL,
  link         TEXT        NOT NULL UNIQUE,
  link_hash    CHAR(64)    NOT NULL UNIQUE,  -- SHA-256 for fast dedup
  source       TEXT        NOT NULL,
  published_at TIMESTAMPTZ,
  sent_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  score        NUMERIC(6,2)
);
```

---

## Troubleshooting

**Agent fetched articles but sent nothing**
→ All articles were already in the DB. Wait 24h or clear the `articles` table for testing:

```sql
TRUNCATE articles;
```

**AI returned 0 articles**
→ Check your `AI_API_KEY` and `AI_PROVIDER` settings. The agent falls back gracefully to the top-scored articles.

**Email not arriving**
→ Check Resend dashboard for delivery status. Ensure `EMAIL_FROM` domain is verified in Resend.

**Database connection error**
→ Ensure `DB_URL` includes `?sslmode=require` if your NeonDB instance requires SSL.
