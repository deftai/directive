/**
 * The sentence list the sentence floor checks (#3550), shared by
 * `scope:complete` (the floor) and `scope:confess` so both see one list (#7587).
 */

import {
  STATEMENT_SENTENCE_NARRATIVE_KEYS,
  stampAcceptanceFromLiteralCapture,
} from "./acceptance.js";

function asRecord(value: unknown): Record<string, unknown> | null {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  return null;
}

/**
 * Narrative text the production stamp reads. A generated brief carries this
 * body. A bare title or an evidence item is not that body (#3550).
 */
function planCarriesNarrativeStatement(plan: Record<string, unknown>): boolean {
  const narratives = asRecord(plan.narratives);
  if (narratives === null) {
    return false;
  }
  for (const key of STATEMENT_SENTENCE_NARRATIVE_KEYS) {
    const value = narratives[key];
    if (typeof value === "string" && /[A-Za-z]/.test(value)) {
      return true;
    }
  }
  return false;
}

function walkedClauseCount(walked: unknown): number {
  const clauses = asRecord(walked)?.clauses;
  return Array.isArray(clauses) ? clauses.length : 0;
}

/**
 * The sentence list the floor checks. A stored list wins. A generated brief
 * that has clauses and narrative statement text, but has not stored a list,
 * still goes through the production stamp (#3550).
 */
export function acceptanceForSentenceFloor(
  plan: Record<string, unknown>,
  walked: unknown,
): unknown {
  const current = plan.acceptance ?? walked;
  const stored = asRecord(plan.acceptance);
  if (stored !== null && Object.hasOwn(stored, "sentences") && stored.sentences !== undefined) {
    return stored;
  }
  if (walkedClauseCount(walked) === 0 || !planCarriesNarrativeStatement(plan)) {
    return current;
  }
  try {
    const stamped = stampAcceptanceFromLiteralCapture(plan);
    if (stamped.acceptance !== undefined) {
      return stamped.acceptance;
    }
  } catch {
    // A safety refusal is already the walk verdict. Do not replace it with a throw.
  }
  return current;
}
