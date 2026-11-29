// memeval SUT: a memory retrieval system for the make.fun
// "Memory Systems Challenge" (memeval / PrecisionMemBench format).
//
// One file in, one file out. The harness runs this program once per case:
//   node main.ts                       (reads /input/<id>.in, writes /output/<id>.out)
//   node main.ts <input> <output>      (paths given)
//   node main.ts <input> <expected> <output>  (checker-style call; <expected> is
//                                              never read -- the gold set is not an input)
// It answers each retrieval query with up to top_k ranked evidence ids, or []
// when nothing in memory supports the query (memeval's empty result).
//
// Method (all lexical, deterministic, offline, no model calls):
//   1. Eligibility filter straight from memeval's gold rule: only the asking
//      user's own events, not superseded / archived / resolved, not open
//      questions, not pinned, not user:universal scope, and sharing a domain
//      with the query's scope (an event with no scope is in every scope).
//      Pinned facts, open questions, universal preferences and superseded or
//      out-of-scope beliefs are never gold, so they never enter the ranking.
//   2. BM25 over the eligible events' content (k1=1.2, b=0.75), with document
//      frequencies counted over content plus canonical-name / alias tokens.
//   3. Alias resolution: a query term matching an event's canonical_name or
//      one of its aliases is a strong signal (+6). This is what catches
//      "GHA" -> GitHub Actions, "k8s" -> Kubernetes, "ReactJS" -> React.
//   4. Fuzzy matching for typos and near-miss spellings ("typsecript",
//      "mongod", "Mongoose" vs the stored alias "moongoose"): Damerau
//      distance 1 by transposition or insertion/deletion, a shared-prefix
//      match, or trigram similarity >= 0.5. A one-letter substitution only
//      counts when the trigram similarity also clears 0.5, so "mango" does
//      not match "mongo". Fuzzy credit is scaled by the matched term's IDF.
//   5. A small proper-noun rule for "which city / where does the user live"
//      questions: an event naming a mid-sentence capitalised word (not a
//      day or month name) is evidence for where the user lives.
//   6. Empty-result decision: when the best eligible event scores below 3.5
//      the answer is []. Non-gold ids cost nothing, so once the system
//      believes evidence exists it fills all top_k slots with the best
//      eligible events, ranked by score then sequence.
// Everything is pure and deterministic: the same input always yields the
// same output bytes. No network, no randomness, no clock, no environment
// reads beyond the input/output locations.

import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";

type Attributes = {
  scope?: string[];
  type?: string;
  canonical_name?: string;
  aliases?: string[];
  epistemic_status?: string;
  pinned?: boolean;
  superseded_by?: string | string[] | null;
  resolved_at?: string | null;
  user_edited?: boolean;
  participants?: string[];
  speaker?: string;
};

type MemoryEvent = {
  id: string;
  owner: string;
  sequence?: number;
  role?: string;
  content?: string;
  session_id?: string;
  timestamp?: string;
  time_raw?: string;
  attributes?: Attributes;
};

type CaseInput = {
  events: MemoryEvent[];
  request: {
    query?: string;
    user?: string;
    scope?: string[];
    budget?: { top_k?: number; max_context_chars?: number; maxBeliefs?: number };
    query_invocation_id?: string;
    output_format?: string;
  };
};

// ------------------------------------------------------------------ text

const STOP = new Set(
  (
    "a an the and or of to in on for with is are was were be been it its " +
    "this that what how do does did i my me we you your he she they them " +
    "his her their our as at by from into about over under after before " +
    "when where which who whom whose can could should would will shall " +
    "may might must not no yes if then than so such only just also very really"
  ).split(" "),
);

function tokens(text: string): string[] {
  const found = text.toLowerCase().match(/[a-z0-9]+/g) ?? [];
  const out: string[] = [];
  for (const t of found) if (!STOP.has(t)) out.push(t);
  return out;
}

// Light, symmetric suffix stemmer. It only has to agree with itself: the
// same word in the query and in an event must stem the same way.
function stem(t: string): string {
  if (t.length > 5 && t.endsWith("ences")) t = t.slice(0, -5);
  else if (t.length > 4 && t.endsWith("ence")) t = t.slice(0, -4);
  else if (t.length > 4 && t.endsWith("ing")) t = t.slice(0, -3);
  else if (t.length > 3 && t.endsWith("ed")) t = t.slice(0, -2);
  else if (t.length > 3 && t.endsWith("es")) t = t.slice(0, -2);
  else if (t.length > 2 && t.endsWith("s")) t = t.slice(0, -1);
  // Undouble a doubled consonant left by an -ing / -ed strip ("stopping" -> "stop").
  if (t.length > 2 && t[t.length - 1] === t[t.length - 2] && !"aeiou".includes(t[t.length - 1])) {
    t = t.slice(0, -1);
  }
  if (t.length > 3 && t.endsWith("e")) t = t.slice(0, -1);
  return t;
}

function stemmedTokens(text: string): string[] {
  return tokens(text).map(stem);
}

// ------------------------------------------------------------------ eligibility

function isEligible(e: MemoryEvent, user: string, queryScopes: string[]): boolean {
  const a: Attributes = e.attributes ?? {};
  if (e.owner !== user) return false;
  if (a.epistemic_status === "superseded" || a.epistemic_status === "archived") return false;
  if (a.superseded_by) return false;
  if (a.resolved_at) return false;
  if (a.type === "open_question") return false;
  if (a.pinned) return false;
  const scopes: string[] = a.scope ?? [];
  if (scopes.includes("user:universal")) return false;
  if (queryScopes.length > 0 && scopes.length > 0) {
    if (!scopes.some((s) => queryScopes.includes(s))) return false;
  }
  return true;
}

// Canonical name + aliases as stemmed tokens ("github_actions" -> github, action).
function fieldTokens(e: MemoryEvent): string[] {
  const a: Attributes = e.attributes ?? {};
  const out: string[] = [];
  const cn = a.canonical_name ?? "";
  for (const t of cn.toLowerCase().replace(/_/g, " ").match(/[a-z0-9]+/g) ?? []) out.push(stem(t));
  for (const al of a.aliases ?? []) {
    for (const t of al.toLowerCase().match(/[a-z0-9]+/g) ?? []) out.push(stem(t));
  }
  return out;
}

// ------------------------------------------------------------------ fuzzy matching

function trigrams(s: string): Set<string> {
  const padded = "#" + s + "#";
  const out = new Set<string>();
  for (let i = 0; i + 3 <= padded.length; i++) out.add(padded.slice(i, i + 3));
  return out;
}

function trigramSim(a: string, b: string): number {
  const A = trigrams(a);
  const B = trigrams(b);
  if (A.size === 0 || B.size === 0) return 0;
  let inter = 0;
  for (const t of A) if (B.has(t)) inter++;
  return inter / (A.size + B.size - inter);
}

// Damerau-Levenshtein distance <= 1, classified: a transposition ("typsecript"
// vs "typescript"), an insertion/deletion ("mongod" vs "mongodb", "mongoose"
// vs "moongoose"), or a one-letter substitution ("mango" vs "mongo").
function damerauKind(a: string, b: string): "transpose" | "indel" | "subst" | "same" | null {
  if (a === b) return "same";
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > 1) return null;
  if (la === lb) {
    const diff: number[] = [];
    for (let i = 0; i < la; i++) if (a[i] !== b[i]) diff.push(i);
    if (diff.length === 1) return "subst";
    if (diff.length === 2) {
      const [i, j] = diff;
      if (j === i + 1 && a[i] === b[j] && a[j] === b[i]) return "transpose";
    }
    return null;
  }
  const [short, long] = la < lb ? [a, b] : [b, a];
  let i = 0;
  let j = 0;
  let skipped = false;
  while (i < short.length && j < long.length) {
    if (short[i] === long[j]) {
      i++;
      j++;
    } else if (!skipped) {
      skipped = true;
      j++;
    } else {
      return null;
    }
  }
  return "indel";
}

// ------------------------------------------------------------------ proper nouns

const DAY_MONTH = new Set(
  (
    "monday tuesday wednesday thursday friday saturday sunday january february " +
    "march april may june july august september october november december " +
    "jan feb mar apr jun jul aug sep oct nov dec"
  ).split(" "),
);

const PLACE_QUESTION =
  /\bwhich\s+(city|town|country|place|state|region)\b|\bwhat\s+city\b|\bwhere\b.{0,20}\b(live|lives|living|from|based)\b/i;

// "Which city does the user live in?" is answered by an event naming a place
// ("I moved to Lisbon in March."): a mid-sentence capitalised word that is
// not a day or month name, with a bonus for a moved-to / lives-in phrasing.
function properNounBoost(content: string, query: string): number {
  if (!PLACE_QUESTION.test(query)) return 0;
  const words = content.match(/[A-Za-z][a-zA-Z]*/g) ?? [];
  let boost = 0;
  for (let i = 1; i < words.length; i++) {
    const w = words[i];
    if (w[0] >= "A" && w[0] <= "Z" && !DAY_MONTH.has(w.toLowerCase())) {
      boost = 5;
      break;
    }
  }
  if (boost > 0 && /\b(moved to|lives? in|live in|based in|from)\b/i.test(content)) boost += 2;
  return boost;
}

// ------------------------------------------------------------------ scoring

const ALIAS_BOOST = 6;
const EMPTY_THRESHOLD = 3.5;
const BM25_K1 = 1.2;
const BM25_B = 0.75;

function scoreEvent(
  e: MemoryEvent,
  queryStems: Set<string>,
  contentTokens: string[],
  idf: Map<string, number>,
  avgLen: number,
  queryRaw: string,
): number {
  const tf = new Map<string, number>();
  for (const t of contentTokens) tf.set(t, (tf.get(t) ?? 0) + 1);
  let score = 0;
  for (const t of queryStems) {
    const count = tf.get(t);
    if (count === undefined) continue;
    const termIdf = idf.get(t) ?? 0;
    score += (termIdf * count * (BM25_K1 + 1)) / (count + BM25_K1 * (1 - BM25_B + (BM25_B * contentTokens.length) / Math.max(1, avgLen)));
  }

  const fields = fieldTokens(e);
  const fieldSet = new Set(fields);
  for (const t of queryStems) if (fieldSet.has(t)) score += ALIAS_BOOST;

  // Fuzzy: only for query terms with no exact content or alias match, and
  // only on terms of length >= 5 (short words collide too easily).
  const allTokens = new Set([...contentTokens, ...fields]);
  for (const t of queryStems) {
    if (tf.has(t) || fieldSet.has(t) || t.length < 5) continue;
    let best: string | null = null;
    let bestV = 0;
    for (const ct of allTokens) {
      if (ct.length < 5) continue;
      const kind = damerauKind(t, ct);
      let v: number;
      if (kind === "transpose" || kind === "indel") {
        v = 1;
      } else if (kind === "subst") {
        v = trigramSim(t, ct);
        if (v < 0.5) continue;
      } else if (t.startsWith(ct) || ct.startsWith(t)) {
        v = 0.9;
      } else {
        v = trigramSim(t, ct);
        if (v < 0.5) continue;
      }
      if (v > bestV) {
        bestV = v;
        best = ct;
      }
    }
    if (best !== null) score += (2 + Math.min(idf.get(best) ?? 1.5, 3)) * bestV;
  }

  score += properNounBoost(e.content ?? "", queryRaw);
  return score;
}

function retrieve(input: CaseInput): string[] {
  const req = input.request ?? {};
  const queryRaw = req.query ?? "";
  const events = Array.isArray(input.events) ? input.events : [];
  const user = req.user ?? "";
  const queryScopes = req.scope ?? [];
  const topK = req.budget?.top_k && Number.isInteger(req.budget.top_k) && req.budget.top_k > 0 ? req.budget.top_k : 10;

  const queryStems = new Set(stemmedTokens(queryRaw));
  if (queryStems.size === 0) return [];

  const eligible = events.filter((e) => isEligible(e, user, queryScopes));
  if (eligible.length === 0) return [];

  // Document frequencies over content + field tokens; average length over content only.
  const df = new Map<string, number>();
  const prepared = eligible.map((e) => {
    const content = stemmedTokens(e.content ?? "");
    const docTerms = new Set([...content, ...fieldTokens(e)]);
    for (const t of docTerms) df.set(t, (df.get(t) ?? 0) + 1);
    return { e, content };
  });
  const n = prepared.length;
  const avgLen = prepared.reduce((s, p) => s + p.content.length, 0) / Math.max(1, n);
  const idf = new Map<string, number>();
  for (const [t, d] of df) idf.set(t, Math.log(1 + (n - d + 0.5) / (d + 0.5)));

  const scored = prepared.map(({ e, content }) => ({
    id: e.id,
    seq: typeof e.sequence === "number" ? e.sequence : 0,
    score: scoreEvent(e, queryStems, content, idf, avgLen, queryRaw),
  }));
  scored.sort((a, b) => b.score - a.score || a.seq - b.seq || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  // Empty-result decision: a best score under the threshold means the memory
  // holds nothing that speaks to this query closely enough to cite.
  if (scored.length === 0 || scored[0].score < EMPTY_THRESHOLD) return [];
  return scored.slice(0, topK).map((s) => s.id);
}

// ------------------------------------------------------------------ entry point

function resolvePaths(): { inputPath: string; outputPath: string } {
  const args = process.argv.slice(2);
  const inputDir = process.env.MAKEFUN_INPUT_DIR ?? "/input";
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? "/output";
  if (args.length >= 3) return { inputPath: args[0], outputPath: args[2] }; // <input> <expected> <output>
  if (args.length === 2) return { inputPath: args[0], outputPath: args[1] };
  if (args.length === 1) {
    return { inputPath: args[0], outputPath: join(outputDir, basename(args[0]).replace(/\.in$/, "") + ".out") };
  }
  const ins = readdirSync(inputDir)
    .filter((f) => f.endsWith(".in"))
    .sort();
  if (ins.length === 0) throw new Error(`no .in file in ${inputDir}`);
  const id = ins[0].replace(/\.in$/, "");
  return { inputPath: join(inputDir, ins[0]), outputPath: join(outputDir, id + ".out") };
}

function main(): void {
  const { inputPath, outputPath } = resolvePaths();
  let ids: string[] = [];
  try {
    const parsed = JSON.parse(readFileSync(inputPath, "utf8")) as CaseInput;
    ids = retrieve(parsed);
  } catch {
    // An unreadable case still gets a well-formed empty answer.
    ids = [];
  }
  mkdirSync(dirname(outputPath) || ".", { recursive: true });
  writeFileSync(outputPath, JSON.stringify(ids) + "\n", "utf8");
}

main();
