/** Settings > LLM Provider: how many characters of object definitions go to the AI with one request. */
import { findById, upsert } from './db';

export const AI_CONTEXT_LIMIT = { default: 60_000, min: 5_000, max: 2_000_000 } as const;

export function clampAiContextLimit(n: unknown): number {
  const v = Math.round(Number(n));
  return Number.isFinite(v) && v > 0 ? Math.min(AI_CONTEXT_LIMIT.max, Math.max(AI_CONTEXT_LIMIT.min, v)) : AI_CONTEXT_LIMIT.default;
}

export function getAiContextLimit(): number {
  try { return clampAiContextLimit(findById<{ limit: number }>('dmcr_settings', 'ai_context_limit')?.limit); } catch { return AI_CONTEXT_LIMIT.default; }
}

export function saveAiContextLimit(n: unknown): number {
  const limit = clampAiContextLimit(n);
  upsert('dmcr_settings', 'ai_context_limit', { limit });
  return limit;
}
