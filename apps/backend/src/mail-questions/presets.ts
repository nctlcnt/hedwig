export const MAIL_QUESTION_PRESETS = {
  actions: '总结接下来可以做的行动',
  explain: '解释这封邮件'
} as const;

export type MailQuestionPreset = keyof typeof MAIL_QUESTION_PRESETS;

export function isMailQuestionPreset(value: string | undefined): value is MailQuestionPreset {
  return value !== undefined && Object.hasOwn(MAIL_QUESTION_PRESETS, value);
}
