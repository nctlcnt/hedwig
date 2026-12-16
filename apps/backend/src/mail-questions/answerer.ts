import { readFileSync } from 'node:fs';
import OpenAI from 'openai';
import type { AppConfig, LlmClassifierConfig } from '../types.js';

export type MailQuestionInput = {
  email: { from: string; subject: string; date: string | null; body: string; bodyMayBeTruncated: boolean };
  today: string;
  earlier: { question: string; answer: string }[];
  question: string;
};
export type MailAnswer = { answer: string; suggestedQuestions: string[] };
export type MailAnswerer = (input: MailQuestionInput) => Promise<MailAnswer>;

const prompt = readFileSync(new URL('../../prompts/email-question.md', import.meta.url), 'utf8');
const MAX_SUGGESTIONS = 3;
const MAX_SUGGESTION_LENGTH = 120;

// Undefined when no text model is configured, for example with the rule classifier.
export function createMailAnswerer(config: AppConfig): MailAnswerer | undefined {
  const { provider, llm, fallbackLlm, maxRetries, requestTimeoutMs } = config.classifier;
  if (provider !== 'openai-compatible' || !llm.apiKey) return undefined;
  const models = [llm, fallbackLlm].filter((model): model is LlmClassifierConfig => model !== undefined).map((model) => ({
    name: model.model,
    client: new OpenAI({ baseURL: model.baseUrl, apiKey: model.apiKey, maxRetries, timeout: requestTimeoutMs })
  }));

  return async (input) => {
    let failure: unknown;
    for (const { name, client } of models) {
      try {
        const completion = await client.chat.completions.create({
          model: name,
          messages: [{ role: 'system', content: prompt }, { role: 'user', content: JSON.stringify(input) }],
          response_format: { type: 'json_object' },
          temperature: 0.2
        });
        return parseMailAnswer(completion.choices[0]?.message.content);
      } catch (error) {
        failure = error;
      }
    }
    throw failure;
  };
}

export function parseMailAnswer(content: string | null | undefined): MailAnswer {
  let value: { answer?: unknown; suggestedQuestions?: unknown } | null;
  try {
    value = JSON.parse(content ?? '') as typeof value;
  } catch {
    // The parser's own message quotes the model output.
    throw new Error('The model returned invalid JSON');
  }
  const answer = typeof value?.answer === 'string' ? value.answer.trim() : '';
  if (!answer) throw new Error('The model returned no answer');
  const suggestions = Array.isArray(value?.suggestedQuestions) ? value.suggestedQuestions as unknown[] : [];
  return {
    answer,
    suggestedQuestions: suggestions
      .flatMap((item) => typeof item === 'string' ? [item.trim().replace(/\s+/g, ' ')] : [])
      .filter((item) => item && item.length <= MAX_SUGGESTION_LENGTH)
      .slice(0, MAX_SUGGESTIONS)
  };
}
