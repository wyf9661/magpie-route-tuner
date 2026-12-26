# Phase two, round two: steady-state group read contract

Base: `c7396d7b7207c738797897369a1d24d647643f2d`. Branch HEAD before this round: `11cda1371a8d0c8443b07ea18916e061af63b272`. Fixed host source: `a0d1d65dae3979f6e84a6d904ae8c861e01bcbfb`.

## Contract finding: no safe batch proof for weight-routed groups

The fixed host does not expose a batch group read that can prove a weight-routed group unchanged:

- `internal/cli/groups_cli.go` `groups()` (1426–1529) prints one human line per group with name, ref/id, routing, stays, rule count, member ids (`typedMember`, 1494), pattern hit counts and agent uses. It omits `Weights`/`WeightTenths`, the per-member `weight` value, and whether a member came from a pattern (`by pattern`). It has no JSON or flag mode.
- `internal/cli/groups_cli.go` `showGroup()` (1535–1610) is the only CLI view that prints per-member weights (`· weight %s`, 1582) and `by pattern`. `groupCmd` (909–1034) accepts exactly one group id; there is no multi-id or batch form.
- `internal/gui/groups.go:885` serves `GET /api/groups` with the full `provider.Group` JSON (including `Weights`/`WeightTenths`, `internal/provider/group.go:209,440`), but the web guard needs the `MAGPIE_WEB_KEY` cookie (`internal/gui/web.go`), and `/v1/magpie/admin/routing-groups` needs an enabled gateway key carrying `Admin` (`internal/gateway/admin.go:13–20`). The plugin host environment only supplies the gateway `OwnKey`/local key as `MAGPIE_KEY`/`MAGPIE_LOCAL_KEY` (`internal/gateway/localkey.go:111`, `internal/plugin/host.go:2946–2986`), which is not an Admin key. The plugin host (`internal/plugin/host.js`) has no group RPC; plugins call the CLI.
- `providers.json` is not a substitute: patterns expand in the daemon read (`internal/provider/groupmatch.go:393`, `withMatches`), while the persisted record stores the unexpanded form; persistence is asynchronous and not the live daemon view.

Therefore, for 43 unchanged weight-routed groups, proving live weights still match the desired weights requires `1 × magpie groups` plus `43 × magpie group <id>` = 44 host reads. `magpie groups` alone cannot prove weights unchanged, and skipping per-group reads based on `state.applied` would be stale-cache validation, which this round forbids. The ≤3-read target is blocked by the fixed host contract; no management credential, host change, or fake optimization was added.

## Safe fixes kept

- Restored the empty/unparseable census abort in `runOnce`: with no parsed groups it returns `"no-groups"` before pause reconciliation, tuning, or managed writes, so `reconcileTempQuotaPause` cannot age/clear ownership records from an empty `groupProviders` set. When hooks pass `contexts: true`, context learning/write-back still runs and persists state, preserving the deployed context behavior that used to run independently of `runOnce`.
- `reconcileManaged` patterns still reconcile on `manual` groups and on plugin-routed groups (`<plugin>/<name>`), matching the deployed behavior and the host's `provider.PluginRouting` shape. Pattern writes still require a valid live read, a valid pattern, and post-write readback; no stale-cache skip.
- `reconcileTempQuotaPause` is byte-for-byte identical to the deployed implementation (verified by diff); pause ownership is unchanged.

## Verification

Network-isolated `bwrap --unshare-net` (only `/usr`, `/bin`, `/lib`, `/lib64`, `/etc`, `/proc`, `/dev`, private `/tmp`, read-only repo/base/Bun, writable work dir):

- Node 22.22.1 `node --test`: 130 pass, 0 fail.
- Bun 1.5.0 `bun test`: 130 pass, 0 fail.
- New regressions (`round2.test.mjs`): empty census aborts before pause ownership/managed writes; `manage.patterns` reconciles on manual and plugin-routed groups.
- Benchmark (`benchmark-tick.mjs`, 15 ticks, 89 groups, 211 refs, 43 unchanged, 46 manual skips), two runs base → candidate:
  - Node wall P95 482–491 → 439–489 ms; parent CPU P50 392–396 → 262 ms; invocation CPU 9.42–9.59 → 7.70–7.87 s.
  - Bun 1.5 wall P95 269–290 → 255–271 ms; parent CPU P50 141–143 → 123–125 ms; invocation CPU 5.13–5.27 → 4.71–4.79 s.
  - Both versions: 44 group reads, 0 group writes. The ≤3-read and P95 −50% targets are not met; CPU P50 improved about 33% (Node) and 12–13% (Bun) from the earlier log/context changes, not from batch reads.
