import { Resend } from 'resend';
import logger from '../utils/logger.js';
import { EMAIL_FROM, RESEND_API_KEY, EMAIL_TO } from '../utils/env.js';

let resend;

function getResend() {
    if (!resend) resend = new Resend(RESEND_API_KEY);
    return resend;
}

export function buildEmailPayload({ html, text }, digestDate) {
    const date = new Date(digestDate).toLocaleDateString('en-US', {
        month: 'short',
        day: 'numeric',
        timeZone: 'UTC',
    });
    return {
        from: EMAIL_FROM || 'onboarding@resend.dev',
        to: EMAIL_TO.trim(),
        subject: `Daily Tech Brief – Top News · ${date}`,
        html,
        text,
    };
}

export async function sendEmail(payload, digestId) {
    const { data, error } = await getResend().emails.send(payload, {
        idempotencyKey: `daily-tech-brief/${digestId}`,
        signal: AbortSignal.timeout(15_000),
    });
    if (error || !data?.id) throw new Error(`Resend API error: ${error?.message || 'missing email ID'}`);

    logger.info('[email] Resend accepted digest', { digestId, providerId: data.id });
    return data.id;
}
