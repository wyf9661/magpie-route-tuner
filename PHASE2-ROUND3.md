# Phase two, round three: independent review fixes

Base: `c7396d7b7207c738797897369a1d24d647643f2d`. Branch HEAD before this round: `342e0f19d227c00c93c0111171d43d0770e88804`. Scope: only the four confirmed review defects; no new cooldown policy, no batch-read claim, no push or deployment.

## 1. Invalid log window: explicit unknown-cost fail-closed handling

`runOnce` now marks every expiring entry with `costKnown: false` when the log window is invalid or incomplete, and skips scoring, weight writes and hard-priority order writes for the round. The old failure path left `usageRows=[]`, which made `estimateCallCost` return `0`, lowering the threshold to `STOP_FLOOR` ($0.02) and marking an expensive expiring provider as not depleted.

Product choice for temp-quota safety: when the usage evidence is unavailable, one-call cost cannot be bounded, so any active temp-quota provider that would otherwise be eligible for pause (`tempQuota`, not manual, not skipped, not checkin-managed, not already manually off/Select-none) is paused through the existing `provider models <pid> none` ownership path and recorded with `costUnknown: true`. This is the least harmful safe choice: allowing the provider to keep routing could spend its expiring quota below one call and fall through to permanent balance, while a fixed dollar threshold cannot bound an unknown per-call cost. While the log window remains invalid, a `costUnknown` pause stays paused instead of being released by the configured fallback threshold. Once a valid window returns, its real call-cost threshold is recomputed; the recorded pause is updated to that known threshold and restored only when the fresh quota reading meets it.

A valid empty/first-run log window is not treated as a failure: `costKnown` stays true, the normal `STOP_FLOOR` applies, and a provider with e.g. $0.50 is not paused blindly. Pause ownership, manual/checkin exclusions, skip providers, managed/pattern reconciliation, and context skip-on-log-failure semantics are unchanged.

## 2. `first_text_ms` retained by the log snapshot

`USAGE_FIELDS` in `log-window.mjs` now includes `first_text_ms`, which `usageStats` reads for the first-text latency metric. Unknown fields are still projected away.

## 3. Decimal live weights parsed safely

`parseGroupLive` now accepts decimal weight tokens (`8.5`, `12.25`, `1.5`) instead of matching only the integer prefix, with a trailing non-digit/non-dot guard and a finite-number check before storing the value. Integer output remains unchanged.

## 4. Pending write recovery after readback failure

Before a weight write, `applyGroupIntent` records `state.pendingWeights[id]` with routing, stays and intended weights. A successful readback commits `state.applied` and clears the pending record. On the next round, if live weights differ from the last verified `state.applied`:

- If live matches the pending intended write (routing `weight`, matching stays and exact weights), live is adopted as verified (`state.applied` updated, pending cleared, overrides cleared) and the current round continues evaluating its own intent; a changed current intent can still write on that round.
- If live matches this round's intent, it is adopted as verified without rewriting, as before.
- If live differs from both, manual live weights are preserved by blocking only the current round; the stale pending attempt is cleared so later rounds re-read live and re-evaluate normally.

The existing manual applied/live conflict behavior is unchanged.

## Verification

- Node 22.22.1 `node --test`: 150 pass, 0 fail.
- Bun 1.4.4 `bun test`: 150 pass, 0 fail.
- Focused regressions: log-window `first_text_ms` projection; `parseGroupLive` decimal weights; scheduler pending readback adoption and mismatch re-evaluation; round-two malformed-usage expiring pause/no-write/no-hard-priority with valid-log recovery and valid-empty no-blind-pause.
- Benchmark (`benchmark-tick.mjs`, 15 ticks, 89 groups, 211 refs, 43 unchanged, 46 manual skips), two runs base `c7396d7` → candidate, same 44 group reads and 0 group writes:
  - Node wall P95 477–478 → 407–469 ms; parent CPU P50 394–397 → 246–258 ms; invocation CPU 9.41–9.40 → 7.27–7.65 s.
  - Bun wall P95 276–285 → 227–252 ms; parent CPU P50 153–159 → 129–131 ms; invocation CPU 5.02–5.36 → 4.41–4.74 s.
