# Daily Tech News Agent — Project Walkthrough

> **Purpose of this document**: A comprehensive, interview-ready deep dive into every aspect of the project — architecture, code modules, design decisions, and talking points you can use to explain this confidently.

---

## 1. What is This Project?

An **autonomous AI-powered agent** that runs every day on a cron schedule (via GitHub Actions), aggregates tech news from multiple sources, uses an LLM to curate and summarize the best stories, and delivers a polished HTML email digest straight to your inbox.

**One-sentence pitch:**

> "I built a scheduled news agent that fetches articles daily from RSS feeds, Hacker News, and GitHub Trending, deduplicates them against a PostgreSQL database, scores them with a weighted keyword algorithm, has an LLM pick and summarize the top stories, and delivers a styled email — with a Neon outbox so delivery can recover independently of content generation."

### Tech Stack

| Layer      | Technology                          | Why                                                     |
| ---------- | ----------------------------------- | ------------------------------------------------------- |
| Runtime    | Node.js 20 (ES Modules)             | Async I/O is perfect for parallel HTTP calls            |
| AI         | Vercel AI SDK + Gemini / OpenRouter | Provider-agnostic SDK; swap models via env var          |
| Database   | PostgreSQL on NeonDB                | Article history and durable email outbox        |
| Email      | Resend API                          | Developer-first transactional email; generous free tier |
| Scheduling | GitHub Actions cron                 | Free CI/CD minutes; no server to maintain               |
| Resilience | Source retries, AI fallback, outbox | Each stage can recover according to its failure mode          |

---

## 2. Architecture Flow

```mermaid
flowchart TB
    daily["Daily cron at 07:11 UTC or manual run"]
    recovery["Hourly recovery at minute 41"]

    subgraph prepare["Prepare the digest"]
        direction TB
        existing{"Digest exists for the<br/>UTC date and destination?"}
        fetch["Fetch RSS, Hacker News, and GitHub Trending"]
        shortlist["Validate and deduplicate links<br/>Rank up to 30 candidates"]
        select["Summarize with AI<br/>Fall back to ranked source descriptions"]
        enqueue["Render and save the email and article list"]
        skip["Skip preparation"]
        existing -->|No| fetch --> shortlist --> select --> enqueue
        existing -->|Yes| skip
    end

    subgraph database["Neon Postgres"]
        history[("Accepted article history")]
        outbox[("Digest outbox")]
    end

    subgraph dispatch["Dispatch pending digests"]
        direction TB
        claim["Claim a pending row with a two-minute lease"]
        send["Send the saved payload to Resend<br/>Use the digest ID as the idempotency key"]
        accepted{"Resend returns an email ID?"}
        record["Atomically record provider acceptance and article history"]
        defer["Release the lease and defer the next attempt"]
        review["Flag unresolved attempts for review after 23 hours"]
        claim --> send --> accepted
        accepted -->|Yes| record
        accepted -->|No| defer
    end

    daily --> existing
    enqueue -->|Immediate dispatch| claim
    skip --> claim
    recovery --> claim
    recovery --> review
    history -.-> shortlist
    outbox -.-> shortlist
    enqueue --> outbox
    outbox --> claim
    record --> history
    record --> outbox
    defer --> outbox
    review --> outbox
```

The diagram follows a run with fresh candidates. If every valid article is already accounted for, preparation finishes without creating a digest. If all sources yield zero usable articles, preparation fails. GitHub Actions can still dispatch previously queued digests in either case.

If the runner stops after Resend accepts the request, the lease eventually expires. A later dispatch uses the original payload and idempotency key. After 23 hours from the first attempt, an unresolved digest moves to `needs_review` so it can be reconciled before replay. Resend retains idempotency keys for 24 hours. [Resend idempotency docs](https://resend.com/docs/dashboard/emails/idempotency-keys)

---

## 3. File-by-File Deep Dive

### 3.1 Entry Point — [worker.js](src/worker.js)

- **Preparation** checks for an existing digest by UTC date and destination. It validates HTTP(S) links, deduplicates candidates within the run, and checks article history before ranking.
- **Dispatch** processes up to ten pending digests per invocation. Failed sends are deferred for at least 15 minutes, with the next opportunity coming from the recovery schedule or a manual run.
- **Execution modes** include `--prepare-only`, `--dispatch-only`, and the default local run, which does both. Each mode closes the Neon connection pool on exit.
- **Observability** includes database startup and ingestion timings, preparation counts, and delivery outcomes. A fatal error makes the CLI exit with a nonzero status.

---

### 3.2 News Fetcher — [newsFetcher.js](src/services/newsFetcher.js)

**Role**: Aggregates articles from three heterogeneous data sources.

#### Data Sources

| Source                              | Method                                                                                                                           | API / Protocol           | Articles per run |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------ | ---------------- |
| TechCrunch, The Verge, Ars Technica | [fetchRSSFeeds()](src/services/newsFetcher.js#L82-L92)         | RSS/XML via `rss-parser` | ~40–60           |
| Hacker News                         | [fetchHackerNews()](src/services/newsFetcher.js#L112-L145)     | Firebase REST API        | ~40–60           |
| GitHub Trending                     | [fetchGitHubTrending()](src/services/newsFetcher.js#L148-L197) | HTML scraping (regex)    | ~20–25           |

**Key design decisions**:

- **`Promise.allSettled`** (not `Promise.all`): If one source fails (e.g., GitHub rate-limits you), the other two still succeed. The agent logs the failure and continues with partial data. This is used at [line 58](src/services/newsFetcher.js#L58).
- **[normalizeArticle()](src/services/newsFetcher.js#L17-L26)**: Every source returns different shapes. This function unifies them into `{ title, link, description, source, publishedAt, hnScore }`.
- **[isRecent()](src/services/newsFetcher.js#L28-L32)**: Filters articles older than `MAX_ARTICLE_AGE_HOURS` (default 25h) to keep the digest fresh. Returns `true` for articles without a date (GitHub Trending has no timestamp).
- **[batchFetch()](src/services/newsFetcher.js#L46-L54)**: Fetches HN stories in batches of 20 to avoid overwhelming the Firebase API with 60 concurrent requests.
- **[stripHtml()](src/services/newsFetcher.js#L34-L44)**: Simple regex-based HTML sanitizer for RSS content snippets and HN text. No external dependency needed for this lightweight use case.
- **`AbortSignal.timeout()`**: Every HTTP call has a timeout (5–10 seconds) to prevent the worker from hanging.

**Interview talking point**: _"I chose HTML scraping for GitHub Trending because there's no official API for trending repos. The regex is fragile — if GitHub changes their markup it breaks — but it's acceptable for a daily digest where a missed source just means fewer articles, not a crash, thanks to `Promise.allSettled`."_

---

### 3.3 Scoring Algorithm — [scorer.js](src/utils/scorer.js)

**Role**: Pre-AI ranking pass. Reduces ~100 candidates to the top 30 before sending to the LLM (saves tokens and latency).

#### Scoring formula

```
score = keyword_relevance + hacker_news_bonus + recency_bonus
```

| Signal                | How it works                                                                                                               | Max contribution             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------- | ---------------------------- |
| **Keyword relevance** | Matches title + description against 6 weighted term groups (AI=10, DevTools=8, Security=7, Startups=5, BigTech=4, Cloud=2) | ~36 (if every group matches) |
| **HN score**          | `min(hnScore / 100, 5)` — caps at 5 to prevent HN from dominating                                                          | 5                            |
| **Recency**           | Linear decay over 12 hours: `(1 - ageHours/12) * 3` — newer = higher                                                       | 3                            |

**Key design decisions**:

- **Pre-filter before AI**: Sending 100+ articles to an LLM is expensive and slow. The scorer narrows it to 30, then the LLM picks the final 8–10. This caps the number of candidates included in the prompt.
- **`break` after first match per group** ([line 21](src/utils/scorer.js#L21)): Prevents double-counting if an article mentions both "openai" and "gpt" — it still only gets 10 points from the AI group.
- **Configurable**: Users can tune `KEYWORD_WEIGHTS` to match their interests without touching the AI prompt.

**Interview talking point**: _"The two-pass ranking architecture — rule-based scoring first, then LLM curation — is inspired by how search engines work: a cheap retrieval phase followed by an expensive re-ranking phase. This keeps AI costs low while still leveraging LLM intelligence for the final selection."_

---

### 3.4 AI Service — [aiService.js](src/services/aiService.js)

The worker passes up to 30 ranked candidates to Gemini or OpenRouter through the Vercel AI SDK. The model returns article indices and summaries. The worker validates the indices and uses the original titles, links, and sources.

The model call has a 30-second deadline, one retry, and a 2,000-token output limit. Provider errors, invalid responses, and empty selections fall back to the highest-ranked articles and their source descriptions. The default digest size is 10 articles and can be set with `TOP_ARTICLES_COUNT`.

---

### 3.5 Database Service — [dbService.js](src/db/dbService.js)

The worker initializes both PostgreSQL tables on Neon at startup.

| Table | What it stores |
| --- | --- |
| `articles` | Article metadata and link hashes for digests accepted by Resend |
| `digest_outbox` | The rendered email, selected article records and hashes, and delivery state for each digest |

- **Digest uniqueness** comes from the constraint on `(digest_date, destination)`. A concurrent preparation attempt can only insert one row for that date and destination.
- **Article deduplication** uses a bulk lookup against accepted article history and articles held by `pending` or `needs_review` digests. The current hash normalizes URLs by trimming and lowercasing them.
- **Concurrent dispatch** uses `FOR UPDATE SKIP LOCKED` to claim work and a two-minute lease to recover abandoned claims. The lease token prevents an earlier worker from acknowledging a row reclaimed by another invocation.
- **Atomic acceptance** records the Resend email ID and inserts the articles into history in a single SQL statement. The Resend request happens outside that database operation.

---

### 3.6 Email Formatter — [formatter.js](src/services/formatter.js)

**Role**: Generates both HTML and plaintext versions of the email digest.

**Key design decisions**:

- **Inline CSS**: Email clients (Gmail, Outlook) strip `<link>` and `<style>` tags from the `<head>`. The styles here are within a `<style>` block which works for most modern clients, and the design uses basic CSS properties for maximum compatibility.
- **Dual format**: [formatEmail()](src/services/formatter.js#L1-L187) returns `{ html, text }`. The plaintext version ([buildPlainText()](src/services/formatter.js#L210-L226)) is a fallback for email clients that don't render HTML.
- **XSS prevention**: [escapeHtml()](src/services/formatter.js#L228-L236) escapes `&`, `<`, `>`, `"`, `'` in titles and summaries. Since the content comes from external RSS feeds, this prevents HTML injection.
- **Responsive design**: Uses `max-width: 680px` with auto margins, system font stack (`-apple-system, BlinkMacSystemFont, ...`), and percentage-based padding.

---

### 3.7 Email Service — [emailService.js](src/services/emailService.js)

Preparation stores the sender, recipient, UTC-dated subject, HTML, and plain text in the outbox. The dispatcher sends that saved payload with a 15-second request timeout and an idempotency key derived from the digest ID. The returned email ID records Resend acceptance. Delivery to the recipient's mailbox is a separate outcome.

---

### 3.8 Utilities

#### [logger.js](src/utils/logger.js)

- Structured logging with ISO timestamps, log levels, and optional JSON metadata.
- Respects `LOG_LEVEL` env var (debug/info/warn/error).
- Zero dependencies — just wraps `console.*`.

#### [retry.js](src/utils/retry.js)

- Generic [withRetry(fn, opts)](src/utils/retry.js#L3-L22) wrapper with **exponential backoff**. The delay doubles after each failed attempt until the configured attempt limit.
- Logs each retry attempt with the error message.
- Used for RSS, Hacker News, and GitHub Trending fetches.

#### [env.js](src/utils/env.js)

- Centralizes all `process.env` access. Modules import named constants instead of reading `process.env` directly.
- Makes it easy to see every env var the project depends on in one place.

---

### 3.9 CI/CD — [cron.yml](.github/workflows/cron.yml)

- **Daily preparation** runs at 07:11 UTC (12:41 p.m. IST) and dispatches pending digests afterward.
- **Hourly recovery** runs at minute 41 and dispatches saved digests without calling news sources or the model.
- **Manual runs** prepare the current UTC day's digest if needed and dispatch pending work.
- **Runner configuration** uses Node.js 20, `npm ci --production`, and a 10-minute job timeout. The preparation step receives the AI configuration and the dispatch step receives the Resend API key. Both use the Neon connection string.

---

## 4. Design Decisions & Trade-offs

### Why no frontend?

This is a **headless agent**, not a web app. The "UI" is the email itself. This keeps the project focused, zero-hosting-cost, and serverless.

### Why Vercel AI SDK instead of calling Gemini/OpenRouter directly?

The SDK provides a **unified interface** across providers. Switching from Gemini to OpenRouter is a one-line env var change with no code modifications. It also handles streaming, retries, and token counting.

### Why PostgreSQL (NeonDB) instead of a JSON file or SQLite?

- **Persistent across runs**: GitHub Actions spins up a fresh VM each run — local files are lost.
- **Concurrent safety** uses the outbox unique key for preparation and row locking with a lease for dispatch.
- **Queryable**: Can run ad-hoc queries to analyze article history, most common sources, etc.

### Why SHA-256 hashing for dedup instead of just checking URLs?

Hashing the trimmed, lowercased URL produces a fixed-width lookup key. URLs with different tracking parameters or trailing slashes still hash differently. Different paths that vary only by case can share a hash under the current normalization.

### Why use `Promise.allSettled` for sources?

A failed source can be logged while successful sources still contribute articles. The worker waits for every source to finish, so the slowest source can delay preparation.

### Why use a Postgres outbox?

Preparation can commit a complete digest before contacting Resend. A retry can then reuse the payload and the provider key after a runner failure or an ambiguous response. The hourly recovery cadence keeps the dispatch setup simple and can add roughly an hour of delay when the immediate attempt fails. Resend's idempotency retention sets the boundary for unattended retries.

### Why a two-stage ranking (scorer + AI)?

- **Cost** falls with a smaller shortlist. The actual token savings depend on the size of the source descriptions.
- **Latency**: Smaller prompts = faster responses.
- **Quality**: The scorer handles mechanical ranking (keywords, recency); the LLM handles semantic judgment (is this actually interesting? are two articles about the same event?).

---

## 5. Key Interview Talking Points

### "Walk me through how data flows"

> I fetch articles in parallel, deduplicate them against Neon, and rank the top 30 for AI curation. Then I store the rendered digest in the Neon outbox. The dispatcher sends the stored email through Resend and records the accepted email ID and article history together.

### "What happens if the runner crashes after sending?"

> The pending row becomes claimable when its lease expires. The next dispatcher sends the same payload with the same Resend idempotency key. If the result is still unresolved after 23 hours from the first attempt, the digest needs review before replay.

### "What happens if the model is down?"

> The worker uses the highest-ranked articles and their source descriptions to prepare the digest. The outbox and delivery process work the same way.

### "What would you improve?"

> 1. **Add more sources**: Product Hunt, Dev.to, ArXiv for research papers.
> 2. **User preferences**: Let subscribers pick their topic weights instead of hardcoding `KEYWORD_WEIGHTS`.
> 3. **Structured output** can validate the model response with a schema when the configured model supports it.
> 4. **Caching**: Cache the GitHub Trending HTML response to avoid scraping on retries.
> 5. **Analytics**: Track open rates and click-through rates to auto-tune article selection over time.
> 6. **Multi-recipient**: Support multiple subscribers with personalized digests.

### "Why did you build this?"

> I wanted a project that combined multiple real-world engineering concerns: parallel data ingestion, LLM integration with fallbacks, database-backed deduplication, HTML email rendering, and CI/CD automation — all in a small, maintainable codebase. It's something I actually use daily, which kept me motivated to polish the error handling and email design.

---

## 6. Dependency Summary

| Package                       | Version  | Purpose                                     |
| ----------------------------- | -------- | ------------------------------------------- |
| `ai`                          | ^6.0.197 | Vercel AI SDK — unified interface to LLMs   |
| `@ai-sdk/google`              | ^3.0.80  | Gemini provider for Vercel AI SDK           |
| `@openrouter/ai-sdk-provider` | ^2.9.0   | OpenRouter provider for Vercel AI SDK       |
| `rss-parser`                  | ^3.13.0  | Parse RSS/Atom XML feeds                    |
| `node-fetch`                  | ^3.3.2   | HTTP client for HN API and GitHub scraping  |
| `pg`                          | ^8.21.0  | PostgreSQL client (connection pooling)      |
| `resend`                      | ^6.12.4  | Transactional email API                     |
| `dotenv`                      | ^17.4.2  | Load `.env` into `process.env`              |
| `node:crypto`                 | Built in | SHA-256 link hashes and outbox UUIDs        |

---

## 7. Running the Project

```bash
# Clone and install
git clone https://github.com/Dutta2005/daily-tech-news-agent
cd daily-tech-news-agent
npm install

# Configure environment
cp .env.example .env
# Fill in: DB_URL, AI_API_KEY, AI_PROVIDER, RESEND_API_KEY, EMAIL_FROM, EMAIL_TO

# Run locally
node src/worker.js
```

Use `node src/worker.js --prepare-only` to queue today's digest in the configured Neon database. Use `node src/worker.js --dispatch-only` to process pending digests. Check for these log messages on a successful run with fresh articles.

```text
[worker] Digest preparation complete
[email] Resend accepted digest
[outbox] Recorded acceptance
```
