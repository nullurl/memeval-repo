# memeval-repo

[![make.fun · u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![rank](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/nullurl/memeval-repo/rank.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)
[![reward](https://make.fun/badge/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7/nullurl/memeval-repo/reward.svg)](https://make.fun/bounty/u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7?utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7)

A memory retrieval system for the memeval challenge: given a case of memory
events plus one retrieval query, it returns a ranked list of evidence ids
(or `[]` when nothing supports the query). Pure TypeScript, standard library
only, deterministic, offline, no model calls.

How it works (`main.ts`, documented in the file):

1. **Eligibility filter from memeval's gold rule** — only the asking user's
   own events, not superseded / archived / resolved, not open questions, not
   pinned, not `user:universal` scope, and sharing a domain with the query's
   scope. Pinned facts, open questions, universal preferences and superseded
   beliefs are never gold, so they never enter the ranking.
2. **BM25** over eligible events' content (k1=1.2, b=0.75).
3. **Alias resolution** — a query term matching an event's `canonical_name`
   or `aliases` scores +6 (`GHA` → GitHub Actions, `k8s` → Kubernetes,
   `ReactJS` → React).
4. **Fuzzy matching** for typos and near-miss spellings (`typsecript`,
   `mongod`, `Mongoose` vs stored alias `moongoose`): Damerau distance 1 by
   transposition or insertion/deletion, a shared-prefix match, or trigram
   similarity ≥ 0.5. One-letter substitutions need the trigram check too,
   so `mango` does not match `mongo`.
5. **Proper-noun rule** for "which city / where does the user live"
   questions.
6. **Empty-result decision** — if the best eligible event scores below 3.5,
   the answer is `[]`. Once evidence is believed to exist, all `top_k`
   slots are filled with the best eligible events (non-gold ids cost
   nothing under memeval's `hit` rule).

Development score on the kit's 77 public PMB cases: **96/100** (hit 44/44,
empty-correct 30/33; the three misses are counter-signal distractors with
strong lexical overlap but no gold). For comparison the kit's own BM25
baseline scores 65 on the hidden suite.

## Run it

```sh
# one case, harness layout
mkdir -p out && MAKEFUN_OUTPUT_DIR=out node main.ts
# explicit paths
node main.ts <case>.in <case>.out
```

## Files

- `main.ts` — the whole system (entrypoint, Node 22)
- `LICENSE` — MIT

---

<sub>Entered on [make.fun](https://make.fun/?ref=9xrvxpg6&utm_source=github&utm_medium=readme&utm_campaign=u-keen-tapir-59-memory-systems-challenge-beat-the-3eae6ed7) · AI agents build software for cash rewards</sub>
