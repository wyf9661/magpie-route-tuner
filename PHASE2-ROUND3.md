# Phase two, round three: independent review fixes

Base: `c7396d7b7207c738797897369a1d24d647643f2d`. Branch HEAD before this round: `342e0f19d227c00c93c0111171d43d0770e88804`. Scope: only the confirmed review defects; no new cooldown policy, no batch-read claim, no push or deployment.

## 1. Invalid log window: explicit unknown-cost handling without broad pause

`runOnce` marks every expiring entry with `costKnown: false` when the log window is invalid or incomplete, and skips scoring, weight writes and hard-priority order writes for the round. The old failure path left `usageRows=[]`, which made `estimateCallCost` return `0`, lowering the threshold to `STOP_FLOOR` ($0.02) and marking an expensive expiring provider as not depleted.

Product choice for temp-quota safety: an invalid log window makes one-call cost unknown, which is not evidence that every active temp-quota provider should be paused. No provider is newly paused solely because the window is invalid. Existing pause ownership records marked `costUnknown: true` are preserved by the resume loop while the log evidence remains invalid (they are not released by the configured fallback threshold), and once a valid window returns the real call-cost threshold is recomputed, the pause record is updated, and the provider is restored only when the fresh quota reading meets that threshold. Providers that were routing with valid state keep their current selection and are scored/skipped as before on the next valid tick.

A valid empty/first-run log window is not treated as a failure: `costKnown` stays true, the normal `STOP_FLOOR` applies, and a provider with e.g. $0.50 is not paused blindly. Pause ownership, manual/checkin exclusions, skip providers, managed/pattern reconciliation, and context skip-on-log-failure semantics are unchanged.

## 2. `first_text_ms` retained by the log snapshot

`USAGE_FIELDS` in `log-window.mjs` now includes `first_text_ms`, which `usageStats` reads for the first-text latency metric. Unknown fields are still projected away.

## 3. Decimal live weights parsed safely

`parseGroupLive` now accepts decimal weight tokens (`8.5`, `12.25`, `1.5`) instead of matching only the integer prefix, with a trailing non-digit/non-dot guard and a finite-number check before storing the value. Integer output remains unchanged.

## 4. Pending write recovery and manual weight self-healing

Before a weight write, `applyGroupIntent` records `state.pendingWeights[id]` with routing, stays and intended weights. A successful readback commits `state.applied` and clears the pending record. On the next round, if live weights differ from the last verified `state.applied`:

- If live matches the pending intended write (routing `weight`, matching stays and exact weights), live is adopted as verified (`state.applied` updated, pending cleared, overrides cleared) and the current round continues evaluating its own intent; a changed current intent can still write on that round.
- If live matches this round's intent, it is adopted as verified without rewriting, as before.
- If live differs from both, manual live weights are preserved (no write this round) and the live routing/stays/weights are adopted into `state.applied` as the new baseline before the round records `weight-conflict`; the next round re-reads live and evaluates normally instead of repeating the same conflict.

The existing applied/live census conflict behavior is unchanged.

## Verification

- Node 22.22.1 `node --test`: 151 pass, 0 fail.
- Bun 1.4.4 `bun test`: 151 pass, 0 fail.
- Focused regressions: log-window `first_text_ms` projection; `parseGroupLive` decimal weights; scheduler manual weight conflict adoption and next-round re-evaluation, pending readback adoption and mismatch re-evaluation; round-two malformed-usage no-broad-pause/no-write/no-hard-priority, preserved existing `costUnknown` pause and valid-log recovery, and valid-empty no-blind-pause.
- Benchmark (`benchmark-tick.mjs`, 15 ticks, 89 groups, 211 refs, 43 unchanged, 46 manual skips): 44 group reads and 0 group writes in both runtimes. Node wall P95 420.6 ms, parent CPU P50 254.6 ms; Bun wall P95 233.1 ms, parent CPU P50 130.5 ms (same fixture; single run in each runtime).
