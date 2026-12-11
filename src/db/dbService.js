import { createHash, randomUUID } from 'node:crypto';
import logger from "../utils/logger.js";
import { DB_URL } from '../utils/env.js';

let pool;

async function getPool() {
    if (pool) return pool;

    const { default: pg } = await import('pg');
    const { Pool } = pg;

    pool = new Pool({
        connectionString: DB_URL,
        ssl: {
            rejectUnauthorized: false
        },
        max: 5,
        idleTimeoutMillis: 30000,
        connectionTimeoutMillis: 5000
    });

    pool.on('error', (err) => logger.error('[db] Unexpected pool error', { error: err.message }));
    return pool;
}

function hashLink(link) {
    return createHash('sha256').update(link.trim().toLowerCase()).digest('hex');
}

export async function initDB() {
    const db = await getPool();
    await db.query(`
    SELECT pg_advisory_xact_lock(391771263);

    CREATE TABLE IF NOT EXISTS articles (
      id           SERIAL PRIMARY KEY,
      title        TEXT        NOT NULL,
      link         TEXT        NOT NULL UNIQUE,
      link_hash    CHAR(64)    NOT NULL UNIQUE,
      source       TEXT        NOT NULL,
      published_at TIMESTAMPTZ,
      sent_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      score        NUMERIC(6,2)
    );
 
    CREATE INDEX IF NOT EXISTS idx_articles_link_hash ON articles (link_hash);
    CREATE INDEX IF NOT EXISTS idx_articles_sent_at   ON articles (sent_at DESC);

    CREATE TABLE IF NOT EXISTS digest_outbox (
      id                UUID PRIMARY KEY,
      digest_date       DATE NOT NULL,
      destination       TEXT NOT NULL,
      payload           JSONB NOT NULL,
      articles          JSONB NOT NULL,
      article_hashes    TEXT[] NOT NULL,
      status            TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'accepted', 'needs_review')),
      next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      first_attempt_at  TIMESTAMPTZ,
      lease_until       TIMESTAMPTZ,
      lease_token       UUID,
      provider_id       TEXT,
      accepted_at       TIMESTAMPTZ,
      UNIQUE (digest_date, destination)
    );

    CREATE INDEX IF NOT EXISTS idx_digest_outbox_pending
      ON digest_outbox (next_attempt_at) WHERE status = 'pending';

    CREATE TABLE IF NOT EXISTS digest_no_news (
      digest_date DATE NOT NULL,
      destination TEXT NOT NULL,
      recorded_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      PRIMARY KEY (digest_date, destination)
    );
  `);
    logger.info('[db] Schema initialized');
}

export async function filterUnseen(links) {
    if (!links.length) return new Set();

    const db = await getPool();
    const hashes = links.map(hashLink);

    const { rows } = await db.query(
        `SELECT link_hash::text AS link_hash FROM articles WHERE link_hash = ANY($1::text[]::bpchar[])
         UNION
         SELECT hashes.link_hash FROM digest_outbox
         CROSS JOIN LATERAL unnest(article_hashes) AS hashes(link_hash)
         WHERE status IN ('pending', 'needs_review')
           AND article_hashes && $1::text[] AND hashes.link_hash = ANY($1::text[])`,
        [hashes]
    );

    const seenHashes = new Set(rows.map((r) => r.link_hash));
    const unseenLinks = links.filter((l) => !seenHashes.has(hashLink(l)));
    return new Set(unseenLinks);
}

export async function enqueueDigest(digestDate, payload, articles) {
    const db = await getPool();
    const articleRows = articles.map((article) => ({
        title: article.title,
        link: article.link,
        link_hash: hashLink(article.link),
        source: article.source,
        published_at: article.publishedAt ? new Date(article.publishedAt) : null,
        score: article.score ?? 0,
    }));
    const { rowCount } = await db.query(
        `INSERT INTO digest_outbox (id, digest_date, destination, payload, articles, article_hashes)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (digest_date, destination) DO NOTHING`,
        [randomUUID(), digestDate, payload.to, payload, JSON.stringify(articleRows),
            articleRows.map((article) => article.link_hash)]
    );
    return rowCount === 1;
}

export async function findDigestStatus(digestDate, destination) {
    const db = await getPool();
    const { rows } = await db.query(
        `SELECT status FROM digest_outbox WHERE digest_date = $1 AND destination = $2`,
        [digestDate, destination]
    );
    return rows[0]?.status;
}

export async function recordNoNews(digestDate, destination) {
    const db = await getPool();
    await db.query(
        `INSERT INTO digest_no_news (digest_date, destination)
         VALUES ($1, $2) ON CONFLICT (digest_date, destination) DO NOTHING`,
        [digestDate, destination]
    );
}

export async function findDigestOutcome(digestDate, destination) {
    const db = await getPool();
    const { rows } = await db.query(
        `SELECT COALESCE(outbox.status, CASE WHEN no_news.recorded_at IS NOT NULL THEN 'no_news' END) AS status,
                CASE WHEN outbox.id IS NOT NULL THEN outbox.accepted_at ELSE no_news.recorded_at END AS completed_at
         FROM (VALUES ($1::date, $2::text)) AS expected(digest_date, destination)
         LEFT JOIN digest_outbox AS outbox USING (digest_date, destination)
         LEFT JOIN digest_no_news AS no_news USING (digest_date, destination)`,
        [digestDate, destination]
    );
    return rows[0];
}

export async function expirePendingDigests() {
    const db = await getPool();
    const { rows } = await db.query(`
        UPDATE digest_outbox SET status = 'needs_review', lease_until = NULL, lease_token = NULL
        WHERE status = 'pending' AND first_attempt_at <= NOW() - INTERVAL '23 hours'
          AND (lease_until IS NULL OR lease_until <= NOW())
        RETURNING id
    `);
    return rows.map(({ id }) => id);
}

export async function claimDigest() {
    const db = await getPool();
    const { rows } = await db.query(
        `WITH ready AS (
            SELECT id FROM digest_outbox
            WHERE status = 'pending' AND next_attempt_at <= NOW()
              AND (lease_until IS NULL OR lease_until <= NOW())
              AND (first_attempt_at IS NULL OR first_attempt_at > NOW() - INTERVAL '23 hours')
            ORDER BY next_attempt_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED
        )
        UPDATE digest_outbox AS digest
        SET lease_token = $1, lease_until = NOW() + INTERVAL '2 minutes',
            first_attempt_at = COALESCE(first_attempt_at, NOW())
        FROM ready WHERE digest.id = ready.id
        RETURNING digest.id, digest.payload, digest.lease_token`,
        [randomUUID()]
    );
    return rows[0];
}

export async function deferDigest(digest) {
    const db = await getPool();
    await db.query(
        `UPDATE digest_outbox
         SET next_attempt_at = NOW() + INTERVAL '15 minutes', lease_until = NULL, lease_token = NULL
         WHERE id = $1 AND lease_token = $2 AND status = 'pending'`,
        [digest.id, digest.lease_token]
    );
}

export async function acceptDigest(digest, providerId) {
    const db = await getPool();
    const { rows } = await db.query(
        `WITH accepted AS (
            UPDATE digest_outbox
            SET status = 'accepted', provider_id = $3, accepted_at = NOW(),
                lease_until = NULL, lease_token = NULL
            WHERE id = $1 AND lease_token = $2 AND status = 'pending'
            RETURNING articles
        ), recorded AS (
            INSERT INTO articles (title, link, link_hash, source, published_at, score)
            SELECT article.title, article.link, article.link_hash, article.source,
                   article.published_at, article.score
            FROM accepted
            CROSS JOIN LATERAL jsonb_to_recordset(accepted.articles) AS article(
                title text, link text, link_hash char(64), source text,
                published_at timestamptz, score numeric
            )
            ON CONFLICT (link_hash) DO NOTHING
        )
        SELECT EXISTS (SELECT 1 FROM accepted) AS accepted`,
        [digest.id, digest.lease_token, providerId]
    );
    if (!rows[0].accepted) throw new Error(`Outbox lease lost for digest ${digest.id}`);
}

export async function closeDB() {
    if (pool) {
        await pool.end();
        pool = null;
        logger.info('[db] Pool closed');
    }
}
