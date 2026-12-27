import type { z } from 'zod';
import { t } from '../../shared/i18n.ts';
import type { AiConnection, AiSource } from '../../shared/types.ts';

/** A read-only function the model may call while working. */
export interface AiTool {
  name: string; description: string; schema: Record<string, unknown>;
  run(input: Record<string, unknown>): Promise<{ text: string; sources: AiSource[] }>;
}

export interface AiRequest<T> {
  /** triage: small and fast. draft: may also ask the online sources. ask: sees the whole mailbox, so nothing may lead out of it. */
  purpose: 'triage' | 'draft' | 'ask';
  system: string; user: string;
  /** JSON Schema of the answer; the reply is additionally checked with `validate`. */
  schema: Record<string, unknown>;
  validate: z.ZodType<T>;
  tools?: AiTool[];
}
export interface AiResult<T> { value: T; model: string; sources: AiSource[]; tokensIn: number; tokensOut: number }

export interface AiEngine {
  connection(): Promise<AiConnection>;
  /** Starts the provider's own browser sign-in and resolves once it is finished. */
  login(): Promise<void>;
  logout(): Promise<void>;
  run<T>(req: AiRequest<T>): Promise<AiResult<T>>;
}

export class AiError extends Error {
  override name = 'AiError';
  /** login: the user has to sign in again. limit: plan limit reached, try much later. retry: temporary. */
  kind: 'login' | 'limit' | 'retry' | 'fatal';
  constructor(kind: AiError['kind'], message: string) { super(message); this.kind = kind; }
}

/** Tolerates code fences and text around the JSON object. */
export function parseAnswer<T>(text: string, validate: z.ZodType<T>): T {
  const start = text.indexOf('{'), end = text.lastIndexOf('}');
  let raw: unknown;
  try { raw = JSON.parse(text.slice(start, end + 1)); } catch { throw new AiError('retry', t('The answer of the AI was incomplete.')); }
  const parsed = validate.safeParse(raw);
  if (!parsed.success) throw new AiError('retry', t('The answer of the AI had an unexpected format.'));
  return parsed.data;
}
