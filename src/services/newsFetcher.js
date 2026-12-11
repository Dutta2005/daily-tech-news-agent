import Parser from 'rss-parser';
import logger from '../utils/logger.js';
import { withRetry } from '../utils/retry.js';
import { MAX_ARTICLE_AGE_HOURS } from '../utils/env.js';

const parser = new Parser();
const USER_AGENT = 'DailyTechNewsAgent/1.0';
const SOURCE_DEADLINE_MS = 12_000;
const HN_DEADLINE_MS = 15_000;
const REQUEST_TIMEOUT_MS = 5_000;
const HN_CONCURRENCY = 20;

const MAX_AGE_HOURS = Number(MAX_ARTICLE_AGE_HOURS) || 25;

const RSS_SOURCES = [
    { name: 'TechCrunch', url: 'https://techcrunch.com/feed/' },
    { name: 'The Verge', url: 'https://www.theverge.com/rss/index.xml' },
    { name: 'Ars Technica', url: 'https://feeds.arstechnica.com/arstechnica/technology-lab' },
];


function normalizeArticle(raw) {
    return {
        title: raw.title,
        link: raw.link,
        description: raw.description || '',
        source: raw.source,
        publishedAt: raw.publishedAt || null,
        hnScore: raw.hnScore || 0,
    };
}

function isRecent(dateInput) {
    if (!dateInput) return true;
    const age = (Date.now() - new Date(dateInput).getTime()) / 3_600_000;
    return age <= MAX_AGE_HOURS;
}

function stripHtml(html) {
    return html
        .replace(/<[^>]*>/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
}

async function fetchResponse(url, sourceSignal, headers) {
    const response = await fetch(url, {
        headers,
        signal: AbortSignal.any([sourceSignal, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    });
    if (!response.ok) {
        await response.body?.cancel();
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status });
    }
    return response;
}

function retrySourceRequest(fn, signal, label) {
    return withRetry(fn, {
        attempts: 2,
        signal,
        label,
        shouldRetry: (err) => !err.status || err.status === 408 || err.status === 429 || err.status >= 500,
    });
}

async function fetchSource(source, deadlineMs, loadArticles) {
    const startedAt = Date.now();
    const signal = AbortSignal.timeout(deadlineMs);
    try {
        const articles = await loadArticles(signal);
        logger.info('[fetcher] Source completed', {
            source,
            durationMs: Date.now() - startedAt,
            articles: articles.length,
            deadlineExceeded: signal.aborted,
        });
        return articles;
    } catch (error) {
        logger.warn('[fetcher] Source failed', {
            source,
            durationMs: Date.now() - startedAt,
            articles: 0,
            deadlineExceeded: signal.aborted,
            status: error.status,
            error: error.message,
        });
        return [];
    }
}

export async function fetchAllNews() {
    const results = await Promise.all([
        ...RSS_SOURCES.map((feed) =>
            fetchSource(feed.name, SOURCE_DEADLINE_MS, (signal) => fetchSingleRSS(feed, signal))
        ),
        fetchSource('Hacker News', HN_DEADLINE_MS, fetchHackerNews),
        fetchSource('GitHub Trending', SOURCE_DEADLINE_MS, fetchGitHubTrending),
    ]);
    return results.flat();
}

async function fetchSingleRSS({ name, url }, signal) {
    return retrySourceRequest(
        async () => {
            const response = await fetchResponse(url, signal, { 'User-Agent': USER_AGENT });
            const body = await response.text();
            signal.throwIfAborted();
            const feed = await parser.parseString(body);
            return feed.items
                .filter((item) => isRecent(item.pubDate || item.isoDate))
                .map((item) => normalizeArticle({
                    title: item.title?.trim() ?? 'Untitled',
                    link: item.link ?? item.guid,
                    description: stripHtml(item.contentSnippet || item.content || item.summary || '').slice(0, 300),
                    source: name,
                    publishedAt: item.pubDate || item.isoDate,
                }));
        },
        signal,
        `RSS:${name}`
    );
}

async function fetchHackerNews(signal) {
    const ids = await retrySourceRequest(
        async () => {
            const response = await fetchResponse('https://hacker-news.firebaseio.com/v0/topstories.json', signal);
            const topStories = await response.json();
            if (!Array.isArray(topStories)) throw new Error('Hacker News returned an invalid story list');
            return topStories.slice(0, 60);
        },
        signal,
        'Hacker News top stories'
    );

    const stories = [];
    const httpFailures = {};
    let failed = 0;
    let started = 0;
    // Each worker takes another ID as soon as its current request settles.
    async function fetchStories() {
        while (!signal.aborted && started < ids.length) {
            const index = started++;
            try {
                const response = await fetchResponse(
                    `https://hacker-news.firebaseio.com/v0/item/${ids[index]}.json`, signal
                );
                stories[index] = await response.json();
            } catch (error) {
                failed++;
                if (error.status) httpFailures[error.status] = (httpFailures[error.status] ?? 0) + 1;
            }
        }
    }

    await Promise.all(Array.from({ length: Math.min(HN_CONCURRENCY, ids.length) }, fetchStories));
    logger.info('[fetcher] Hacker News item requests', { total: ids.length, started, failed, httpFailures });

    return stories
        .filter((story) => story?.url && story.type === 'story' && isRecent(story.time * 1000))
        .map((story) => normalizeArticle({
            title: story.title?.trim() ?? 'Untitled',
            link: story.url,
            description: story.text
                ? stripHtml(story.text).slice(0, 300)
                : `${story.score} points · ${story.descendants ?? 0} comments on Hacker News`,
            source: 'Hacker News',
            publishedAt: new Date(story.time * 1000).toISOString(),
            hnScore: story.score,
        }));
}

async function fetchGitHubTrending(signal) {
    return retrySourceRequest(
        async () => {
            const res = await fetchResponse('https://github.com/trending?since=daily', signal, {
                'User-Agent': USER_AGENT,
                Accept: 'text/html',
            });
            const html = await res.text();
            signal.throwIfAborted();

            const articlePattern = /<article class="Box-row">([\s\S]*?)<\/article>/g;

            const repos = [];
            let match;

            while ((match = articlePattern.exec(html)) !== null && repos.length < 25) {
                const art = match[1];

                const h2Match = /<h2[^>]*>([\s\S]*?)<\/h2>/.exec(art);
                if (!h2Match) continue;
                const h2Content = h2Match[1];

                const h2LinkMatch = /href="\/([\w.-]+\/[\w.-]+)"/.exec(h2Content);
                if (!h2LinkMatch) continue;
                const path = h2LinkMatch[1];

                const title = h2Content.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();

                const descMatch = /<p[^>]*class="[^"]*col-9[^"]*"[^>]*>([\s\S]*?)<\/p>/.exec(art);
                const description = descMatch
                    ? stripHtml(descMatch[1]).trim().slice(0, 300)
                    : 'Trending repository on GitHub today';

                repos.push(normalizeArticle({
                    title: title || path,
                    link: `https://github.com/${path}`,
                    description,
                    source: 'GitHub Trending',
                    publishedAt: null,
                    hnScore: 0,
                }));
            }

            return repos;
        },
        signal,
        'GitHub Trending'
    );
}
