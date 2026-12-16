import type { CleanupConfig, EmailMessage } from '../types.js';
import { withRetry } from '../retry.js';
import type { CleanupDisposition, CleanupRule } from './store.js';

export type CleanupDecision = { disposition: CleanupDisposition; confidence: number; ruleId: number | null };
export type CleanupDecider = (email: EmailMessage, rules: CleanupRule[]) => Promise<CleanupDecision>;

// Starting points, not calibrated on the owner's mail. Anything below them is
// kept, and the owner still confirms every suggestion.
const SUGGEST_THRESHOLD = 0.8;
const RULE_THRESHOLD = 0.8;
// Protecting mail by mistake is harmless, so a keep rule matches more easily.
const KEEP_RULE_THRESHOLD = 0.5;

const REQUEST_TIMEOUT_MS = 20_000;
const MAX_BODY_LENGTH = 6000;

const DISPOSITION_QUESTION = {
  type: 'choice',
  instructions: 'What should happen to this email when its owner cleans up their inbox?',
  criteria: {
    trash: 'Advertising, a promotion, a marketing newsletter, or a one-time code that has expired. It has no lasting value.',
    archive: 'A completed order, a receipt, or a bill that is already paid. Nothing is left to do, but it is worth keeping as a record.',
    keep: 'It needs action, is unpaid or still in progress, is personal, contains other useful information, or it is unclear whether it can be removed.'
  }
};

export class DecisionError extends Error {
  constructor(readonly status: number, readonly retryAfterMs = 0) {
    super(`Decisions API returned HTTP ${status}`);
  }
}

export function createCleanupDecider(config: CleanupConfig, request: typeof fetch = fetch): CleanupDecider {
  return async (email, rules) => {
    const body = JSON.stringify({
      model: config.model,
      input: emailInput(email),
      questions: {
        disposition: DISPOSITION_QUESTION,
        ...Object.fromEntries(rules.map((rule) => [`rule_${rule.id}`, {
          type: 'noul',
          instructions: `The inbox owner wrote this cleanup rule: ${JSON.stringify(rule.text)}. Is this email one of the emails that the rule is about?`
        }]))
      }
    });
    const response = await withRetry(async () => {
      const result = await request(`${config.baseUrl}/decisions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': config.apiKey },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS)
      });
      // Error bodies can quote the request, so only the status leaves this function.
      if (!result.ok) throw new DecisionError(result.status, Number(result.headers.get('retry-after')) * 1000);
      return await result.json() as unknown;
    });
    return resolveDecision(response, rules);
  };
}

export function resolveDecision(response: unknown, rules: CleanupRule[]): CleanupDecision {
  const { answers, prompt_feedback: feedback } = response as {
    answers?: Record<string, { noul?: unknown; probabilities?: Record<string, unknown> }>;
    prompt_feedback?: { block_reason?: unknown };
  };
  if (feedback?.block_reason) return { disposition: 'keep', confidence: 0, ruleId: null };

  const matches = rules.map((rule) => ({ rule, probability: probability(answers?.[`rule_${rule.id}`]?.noul) }));
  // A rule overrides the general judgement; the safest matching effect wins.
  for (const effect of ['keep', 'archive', 'trash'] as const) {
    const threshold = effect === 'keep' ? KEEP_RULE_THRESHOLD : RULE_THRESHOLD;
    const match = matches.find(({ rule, probability }) => rule.effect === effect && probability >= threshold);
    if (match) return { disposition: effect, confidence: match.probability, ruleId: match.rule.id };
  }

  const probabilities = answers?.disposition?.probabilities;
  const trash = probability(probabilities?.trash);
  const archive = probability(probabilities?.archive);
  if (trash >= SUGGEST_THRESHOLD) return { disposition: 'trash', confidence: trash, ruleId: null };
  if (archive >= SUGGEST_THRESHOLD) return { disposition: 'archive', confidence: archive, ruleId: null };
  return { disposition: 'keep', confidence: probability(probabilities?.keep), ruleId: null };
}

function probability(value: unknown): number {
  if (typeof value !== 'number' || !(value >= 0 && value <= 1)) throw new Error('Decisions API returned an invalid answer');
  return value;
}

function emailInput(email: EmailMessage): string {
  const bulk = email.headers.some(({ name }) => name?.toLowerCase() === 'list-unsubscribe');
  return [
    `From: ${email.from}`,
    `Subject: ${email.subject}`,
    `Date: ${email.date?.toISOString() ?? 'unknown'}`,
    `Has an unsubscribe header: ${bulk ? 'yes' : 'no'}`,
    '',
    (email.text || email.snippet).slice(0, MAX_BODY_LENGTH)
  ].join('\n');
}
