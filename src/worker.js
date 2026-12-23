import { pathToFileURL } from 'node:url';
import logger from './utils/logger.js';
import {
    initDB, closeDB, filterUnseen, findDigestStatus, enqueueDigest,
    expirePendingDigests, claimDigest, deferDigest, acceptDigest,
    recordNoNews, findDigestOutcome,
} from './db/dbService.js';
import { fetchAllNews } from './services/newsFetcher.js';
import { summarizeAndFilter } from './services/aiService.js';
import { formatEmail } from './services/formatter.js';
import { buildEmailPayload, sendEmail } from './services/emailService.js';
import { rankArticles } from './utils/scorer.js';

const DELIVERY_TARGET_UTC = '08:26:00Z';
const DELIVERY_ALERT_CUTOFF_UTC = '17:30:00Z';

function getDestination() {
    const destination = process.env.EMAIL_TO?.trim();
    if (!destination) throw new Error('Missing required environment variable: EMAIL_TO');
    return destination;
}

async function prepareDigest(digestDate) {
    const destination = getDestination();

    const existingStatus = await findDigestStatus(digestDate, destination);
    if (existingStatus) {
        logger.info('[worker] Digest already prepared', { digestDate, status: existingStatus });
        return;
    }

    const fetchStartedAt = Date.now();
    const fetched = await fetchAllNews();
    const candidatesByLink = new Map();
    for (const article of fetched) {
        if (typeof article.link !== 'string' || !URL.canParse(article.link)) continue;
        const url = new URL(article.link);
        if (url.protocol !== 'http:' && url.protocol !== 'https:') continue;
        const key = article.link.trim().toLowerCase();
        if (!candidatesByLink.has(key)) candidatesByLink.set(key, article);
    }
    if (!candidatesByLink.size) throw new Error('No usable articles fetched from any source');
    logger.info('[worker] Source ingestion complete', {
        durationMs: Date.now() - fetchStartedAt,
        fetched: fetched.length,
        unique: candidatesByLink.size,
    });

    const candidates = [...candidatesByLink.values()];
    const unseenLinks = await filterUnseen(candidates.map((article) => article.link));
    const fresh = candidates.filter((article) => unseenLinks.has(article.link));
    if (!fresh.length) {
        await recordNoNews(digestDate, destination);
        logger.info('[worker] No new articles for digest', { digestDate });
        return;
    }

    const articles = await summarizeAndFilter(rankArticles(fresh, 30));
    const payload = buildEmailPayload(formatEmail(articles, digestDate), digestDate);
    const enqueued = await enqueueDigest(digestDate, payload, articles);
    logger.info('[worker] Digest preparation complete', { digestDate, enqueued, articles: articles.length });
}

async function checkDelivery(digestDate, startedAt) {
    const target = new Date(`${digestDate}T${DELIVERY_TARGET_UTC}`);
    const cutoff = new Date(`${digestDate}T${DELIVERY_ALERT_CUTOFF_UTC}`);
    const { status, completed_at: completedAt } = await findDigestOutcome(digestDate, getDestination());

    if (completedAt) {
        const outcome = { digestDate, status, completedAt, target };
        if (completedAt <= target) {
            logger.info('[monitor] Digest outcome recorded on time', outcome);
        } else {
            logger.warn('[monitor] Digest outcome recorded after the target time', outcome);
        }
        return;
    }

    const outcomeStatus = status ?? 'missing';
    if (startedAt < cutoff.getTime()) {
        logger.info('[monitor] Digest outcome still outstanding before the alert cutoff', {
            digestDate, status: outcomeStatus, cutoff,
        });
        return;
    }

    throw new Error(`Daily digest ${digestDate} is still outstanding after the ${DELIVERY_ALERT_CUTOFF_UTC} alert cutoff (${outcomeStatus})`);
}

async function dispatchDigests() {
    const expiredIds = await expirePendingDigests();
    const failedIds = [];
    // Bound how much backlog a single invocation can attempt.
    for (let attempt = 0; attempt < 10; attempt++) {
        const digest = await claimDigest();
        if (!digest) break;

        let providerId;
        try {
            providerId = await sendEmail(digest.payload, digest.id);
        } catch (err) {
            failedIds.push(digest.id);
            logger.error('[outbox] Send attempt failed', { digestId: digest.id, error: err.message });
            await deferDigest(digest);
            continue;
        }
        await acceptDigest(digest, providerId);
        logger.info('[outbox] Recorded acceptance', { digestId: digest.id, providerId });
    }
    if (expiredIds.length) logger.error('[outbox] Digests require review', { digestIds: expiredIds });
    if (failedIds.length || expiredIds.length) {
        throw new Error(`Outbox dispatch needs attention (${failedIds.length} deferred, ${expiredIds.length} expired)`);
    }
}

export async function runAgent(mode = 'all') {
    const startedAt = Date.now();
    const digestDate = new Date(startedAt).toISOString().slice(0, 10);
    try {
        if (!process.env.DB_URL) throw new Error('Missing required environment variable: DB_URL');
        if ((mode === 'all' || mode === '--dispatch-only') && !process.env.RESEND_API_KEY) {
            throw new Error('Missing required environment variable: RESEND_API_KEY');
        }
        const dbStartedAt = Date.now();
        await initDB();
        logger.info('[worker] Database ready', { durationMs: Date.now() - dbStartedAt });
        if (mode === '--check-delivery') {
            await checkDelivery(digestDate, startedAt);
        } else if (mode === '--dispatch-only') {
            await dispatchDigests();
        } else {
            try {
                await prepareDigest(digestDate);
            } finally {
                if (mode === 'all') await dispatchDigests();
            }
        }
    } finally {
        await closeDB();
        logger.info('[worker] Run finished', { mode, digestDate, durationMs: Date.now() - startedAt });
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const mode = process.argv[2] ?? 'all';
    if (!['all', '--prepare-only', '--dispatch-only', '--check-delivery'].includes(mode)) {
        logger.error('[worker] Unknown mode', { mode });
        process.exitCode = 1;
    } else {
        runAgent(mode).catch((err) => {
            logger.error('[worker] Run failed', { error: err.message, stack: err.stack });
            process.exitCode = 1;
        });
    }
}
