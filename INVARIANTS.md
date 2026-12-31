# Route-tuner invariants

Verification method: deterministic property tests (`property.test.mjs`) with
seeded generators and bounded exhaustive/differential checks. "Proved" below
means either a bounded exhaustive check over the stated finite domain or an
algebraic argument backed by a property test; it is not a mechanized proof of
the whole plugin or of the Magpie host.

## Invariants

1. **Model-name normalization equals the host.** `sameModelId(x)` must equal
   `catalog.SameModel(x)` at Magpie v0.1.8107: simple one-to-one lowercase,
   Go `TrimSpace`, vendor-prefix removal, gap collapse, version dot/p, and
   snapshot-date removal. *Counterexamples found* by differential fuzzing:
   U+0130 (İ) expanded to two code points, final sigma was contextual, and
   JS `trim()` dropped U+FEFF while keeping U+0085. Fixed with
   `simpleLower`/`GO_SPACE_EDGE`; verified against the real Go function on
   6,350 generated inputs including every BMP single-char insertion (0 diffs).
2. **Pattern globs use Unicode simple case folding.** `k*` matches `Kelvin`
   and `s*` matches `ſeed`, `*` never crosses `\n`, `(?-i)` works. *Counterexample
   found*: JS glob regex used `i` without `u`, failing U+212A/U+017F. Fixed by
   trying `iu` first. Invalid regexes are conservative (`true`) for prune
   safety and strict (`false`) when expanding stored group patterns, matching
   Magpie's `compileRule` skip semantics.
3. **File-backed census mirrors persisted groups.** `createFileGroupReader`
   reads `providers.json` + `providers-state.json`: hidden groups are skipped,
   members are never duplicated, named members precede pattern matches,
   exclusions are honored, `placed` order is honored, group refs reuse prior
   state keys by canonical id or derive `auto/<spelled>` / `group/<id>`,
   `stays` defaults to `auto`, `routing` defaults to `smart`, a member is
   unavailable iff its provider is absent/off/not-ready/endpointless or its
   model is absent from exposed (`on`) + picks, and derived auto groups exist
   only for models exposed by >= 2 distinct providers with no stored group.
   Fresh reads after a write reflect the new persisted weights.
4. **No per-tick CLI stall on hosts with a persisted group list.** When
   `providers.json` carries groups, the tick performs zero `magpie groups` /
   `magpie group <id>` CLI reads; CLI remains only for hosts without a
   persisted group list (fresh installs and legacy fixtures) and as the write
   fallback. Group writes use the host web API (`GET /api/groups` +
   `POST /api/groups/save`, the Routing page's save boundary) when the web
   endpoint and `MAGPIE_WEB_KEY` are available (weight/order intent and member
   add/prune), preserving the full group payload and changing only
   routing/affinity/weights/named members; pattern-matched members stay
   derived. A failed login, unknown group or non-2xx falls back to
   `magpie group set`.
   Production Altare: `magpie groups` hit the 180 s timeout every tick,
   `magpie group <id>` exceeded 120 s and `magpie group set` timed out at 60 s;
   census now takes ~1.3 ms locally on the production snapshot (93 groups), a
   dry-run tick over production logs completes in ~0.3 s, and the host
   `/api/groups` read took ~1.5 s.
5. **Weights are bounded and degradation never promotes.** `scoreGroup` output
   is finite, within `[1, minWeight * maxRatio]`, deterministic; unavailable
   members stay at 1; low balance only caps at `minWeight`; probing/recovering/
   degraded members never exceed `minWeight`.
6. **Confirmation and guard invariants.** Pruning requires two fresh
   observations within 30 minutes; stale watches expire; `shrinkGuard` only
   releases a missing member on a provider deletion newer than the last
   verified write; one `route_id` contributes one reliability observation
   (retries do not inflate `calls`); `withDefaults` clamps every bound and is
   idempotent.
7. **State transitions are budgeted and recoverable.** Pending weight writes
   are recorded before the CLI write and verified on readback; a timed-out
   write is adopted or retried via the persisted snapshot rather than
   corrupted.

## Residual / unverified

* Availability depends on the host's `providers-state.json` freshness; stale
  caches can misclassify a just-exposed model until the host refreshes it
  (bounded by the existing `staleProviderListMaxHours` pruning policy).
* If the web API is unavailable, group writes fall back to the CLI, which can
  time out on very slow hosts; `pendingWeights` recovers the state on the next
  tick. Web endpoint discovery reads the parent daemon's `/proc/<pid>/cmdline`
  `--web` flag on Linux; hosts without it rely on `MAGPIE_WEB_URL` /
  `MAGPIE_WEB_ADDR` or the CLI fallback.
* Formal verification of the Magpie host's file-write atomicity is outside
  this repository; tests assume atomic host saves.
