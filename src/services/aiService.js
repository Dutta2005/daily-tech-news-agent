import { generateText } from 'ai';
import logger from '../utils/logger.js';
import { AI_API_KEY, AI_PROVIDER, GEMINI_MODEL, OPENROUTER_MODEL, TOP_ARTICLES_COUNT } from '../utils/env.js';

const configuredCount = Number(TOP_ARTICLES_COUNT);
const TOP_N = Number.isInteger(configuredCount) && configuredCount > 0 ? configuredCount : 10;

async function buildModel() {
    const provider = AI_PROVIDER?.toLowerCase() || 'gemini';

    if (provider === 'gemini') {
        const { createGoogleGenerativeAI } = await import('@ai-sdk/google');
        const google = createGoogleGenerativeAI({ apiKey: AI_API_KEY });
        const modelId = GEMINI_MODEL || 'gemini-flash-lite-latest';
        logger.info(`[ai] Using Gemini → ${modelId}`);
        return google(modelId);
    }

    if (provider === 'openrouter') {
        const { createOpenRouter } = await import('@openrouter/ai-sdk-provider');
        const openrouter = createOpenRouter({ apiKey: AI_API_KEY });
        const modelId = OPENROUTER_MODEL || 'openrouter/free';
        logger.info(`[ai] Using OpenRouter → ${modelId}`);
        return openrouter(modelId);
    }

    throw new Error(`Unsupported AI provider: ${provider}`);
}

export async function summarizeAndFilter(articles) {
    if (!articles.length) return [];

    const startedAt = Date.now();
    try {
        const model = await buildModel();
        const { text, usage } = await generateText({
            model,
            prompt: buildPrompt(articles),
            temperature: 0.3,
            maxOutputTokens: 2000,
            maxRetries: 1,
            abortSignal: AbortSignal.timeout(30_000),
        });
        const selected = parseAIResponse(text, articles);
        logger.info('[ai] Digest curated', { durationMs: Date.now() - startedAt, usage });
        return selected;
    } catch (err) {
        logger.warn('[ai] Using ranked articles', {
            error: err.message,
            durationMs: Date.now() - startedAt,
        });
        return articles.slice(0, TOP_N).map((article) => ({
            ...article,
            summary: article.description || 'No summary available.',
        }));
    }
}

function buildPrompt(articles) {
    const articlesJson = articles.map((a, i) => ({
        index: i,
        title: a.title,
        description: a.description,
        source: a.source,
        link: a.link,
        score: a.score,
    }));

    return `You are an expert tech journalist and curator. Your job is to select and summarize the most important tech news stories from a list of candidate articles.
 
INPUT ARTICLES (${articles.length} candidates):
${JSON.stringify(articlesJson, null, 2)}
 
INSTRUCTIONS:
1. Select the top ${TOP_N} most important and interesting stories.
2. Prioritize in this order: AI/ML breakthroughs > Developer tools/OSS releases > Security/Privacy > Startup funding/acquisitions >  Big Tech news.
3. Remove duplicate or highly similar stories — keep only the best version.
4. For each selected story, write a 2–3 sentence summary that is informative, neutral, and engaging.
5. Do NOT include stories that are opinion pieces, listicles, or promotional content unless they are genuinely important.
 
OUTPUT FORMAT (strict JSON, no markdown, no commentary outside JSON):
{
  "selected": [
    {
      "index": <original index from input>,
      "summary": "<your 2-3 sentence summary>"
    }
  ]
}
 
Return ONLY the JSON object. No preamble, no explanation.`;
}

function parseAIResponse(raw, originalArticles) {
    const cleaned = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```\s*$/, '').trim();
    const { selected } = JSON.parse(cleaned);
    if (!Array.isArray(selected) || !selected.length) throw new Error('AI returned no selections');

    const indices = new Set();
    return selected.slice(0, TOP_N).map((item) => {
        const index = item?.index;
        if (!Number.isInteger(index) || !originalArticles[index] || indices.has(index)
            || typeof item.summary !== 'string' || !item.summary.trim()) {
            throw new Error('AI returned an invalid or duplicate selection');
        }
        indices.add(index);
        return { ...originalArticles[index], summary: item.summary.trim() };
    });
}
