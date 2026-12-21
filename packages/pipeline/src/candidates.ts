import type { ZhiStore } from "@zhi/core";

export type ProfileCandidateKind = "preference" | "profile" | "interest" | "principle";

export interface ProfileCandidate {
  key: string;
  kind: ProfileCandidateKind;
  title: string;
  statement: string;
  evidence_count: number;
  sessions: string[];
  sources: string[];
  first_seen: string;
  last_seen: string;
}

interface CandidateStorePayload {
  candidates: ProfileCandidate[];
}

const CANDIDATES_PATH = "staging/candidates/profile.json";

export function normalizeCandidateKey(
  kind: ProfileCandidateKind,
  title: string,
): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `${kind}:${slug || "item"}`;
}

export async function loadProfileCandidates(
  store: ZhiStore,
): Promise<ProfileCandidate[]> {
  const snap = await store.storage.read(CANDIDATES_PATH);
  if (!snap) return [];
  try {
    const parsed = JSON.parse(snap.content) as Partial<CandidateStorePayload>;
    return Array.isArray(parsed.candidates) ? parsed.candidates : [];
  } catch {
    return [];
  }
}

async function saveProfileCandidates(
  store: ZhiStore,
  candidates: ProfileCandidate[],
): Promise<void> {
  await store.storage.write(
    CANDIDATES_PATH,
    `${JSON.stringify({ candidates }, null, 2)}\n`,
  );
}

export interface CandidateObservationInput {
  kind: ProfileCandidateKind;
  title: string;
  statement: string;
  sessionKey: string;
  sources: string[];
  promoteCount?: number | undefined;
  now?: Date | undefined;
}

export interface CandidateObservationResult {
  promoted: boolean;
  candidate: ProfileCandidate;
}

/**
 * Record an implicit profile preference/interest observation.
 * First observation stays in staging/candidates/profile.json (count=1).
 * Once confirmed across >= promoteCount distinct sessions, promotes automatically
 * and removes itself from the pending candidate list.
 */
const zhSeg =
  typeof Intl !== "undefined" && typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter("zh-CN", { granularity: "word" })
    : null;

function extractMatchTokens(text: string): Set<string> {
  const tokens = new Set<string>();
  const lower = text.toLowerCase();
  if (zhSeg) {
    for (const s of zhSeg.segment(lower)) {
      const piece = s.segment.trim();
      if (s.isWordLike && piece.length >= 2) tokens.add(piece);
    }
  } else {
    for (const p of lower.split(/\s+/)) {
      if (p.length >= 2) tokens.add(p);
    }
  }
  return tokens;
}

function tokenOverlapRatio(a: string, b: string): number {
  const ta = extractMatchTokens(a);
  const tb = extractMatchTokens(b);
  if (ta.size === 0 || tb.size === 0) return 0;
  let common = 0;
  for (const t of ta) {
    if (tb.has(t)) common++;
  }
  return common / Math.min(ta.size, tb.size);
}

export async function recordProfileCandidate(
  store: ZhiStore,
  input: CandidateObservationInput,
): Promise<CandidateObservationResult> {
  const nowIso = (input.now ?? new Date()).toISOString();
  const threshold = Math.max(1, input.promoteCount ?? 2);
  const key = normalizeCandidateKey(input.kind, input.title);
  const candidates = await loadProfileCandidates(store);

  const incomingText = `${input.title} ${input.statement}`;
  const existingIdx = candidates.findIndex(
    (c) =>
      c.key === key ||
      (c.kind === input.kind &&
        (c.title.trim().toLowerCase() === input.title.trim().toLowerCase() ||
          tokenOverlapRatio(`${c.title} ${c.statement}`, incomingText) >= 0.4)),
  );

  let updated: ProfileCandidate;
  if (existingIdx >= 0) {
    const prev = candidates[existingIdx]!;
    const sessions = Array.from(new Set([...prev.sessions, input.sessionKey]));
    const sources = Array.from(new Set([...prev.sources, ...input.sources]));
    updated = {
      ...prev,
      title: input.title,
      statement: input.statement,
      sessions,
      sources,
      evidence_count: sessions.length,
      last_seen: nowIso,
    };
    candidates[existingIdx] = updated;
  } else {
    updated = {
      key,
      kind: input.kind,
      title: input.title,
      statement: input.statement,
      evidence_count: 1,
      sessions: [input.sessionKey],
      sources: Array.from(new Set(input.sources)),
      first_seen: nowIso,
      last_seen: nowIso,
    };
    candidates.push(updated);
  }

  const promoted = updated.evidence_count >= threshold;
  const remaining = promoted
    ? candidates.filter((c) => c.key !== updated.key)
    : candidates;

  await saveProfileCandidates(store, remaining);

  return { promoted, candidate: updated };
}

export async function pruneExpiredCandidates(
  store: ZhiStore,
  ttlDays: number = 30,
  now: Date = new Date(),
): Promise<number> {
  const candidates = await loadProfileCandidates(store);
  if (candidates.length === 0) return 0;

  const cutoffMs = now.getTime() - ttlDays * 86_400_000;
  const kept = candidates.filter((c) => {
    const ts = Date.parse(c.last_seen);
    if (Number.isNaN(ts)) return false;
    return ts >= cutoffMs;
  });

  const removed = candidates.length - kept.length;
  if (removed > 0) {
    await saveProfileCandidates(store, kept);
  }
  return removed;
}
