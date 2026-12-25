# Phase two, round one: offline verification

Base: `c7396d7b7207c738797897369a1d24d647643f2d`. The trees of `64b38ae6b10a768329edef68727f66a5b25f72c6` and `9e85e661a11fbd86bbfafe0464ec7a07ed8730e4` match. This branch ports selected behavior, not the whole tree. It retains the deployed pause owner, model picks, `pluginLeft`, absence tracking and checkpoint path. A session warning is not model capacity; an explicit model bound in a 429 can still be learned. `samples` is the count of distinct observations in the current window, not a lifetime count; raw request identities are not persisted.

## Host contract

- The existing `MAGPIE_PROVIDERS_STATE` input is used as a provider/model catalog, not as evidence of current routing groups or a write precondition. Disk configuration and web display state are not interchangeable with the expanded daemon view. In the local upstream reference (`cebd0d4c35296faaba2142e6850a551d09ac18c4`), `internal/gui/groups.go` exposes `Group`, `memberInfo` and pattern hits through the web host; `internal/cli/groups_cli.go` looks up a group and saves it with no caller-supplied revision. The exact phase-one host contract was not exercised. No suitably scoped, verified batch group read was available for this change. Do not add the web management credential to the plugin or substitute an asynchronously persisted file.
- Keep the census and per-group CLI detail reads; missing or disagreeing records block writes for that group. Retain supported incremental operations with readback. Observed conflicts abort subsequent operations for that group during the tick. There is still a race after the pre-read; this is not compare-and-swap. Whole membership replacements, including hard-priority reorders, are blocked when necessary. An already-correct order may be kept or selected without rewriting membership. Managed group creation is deferred when absence cannot be established reliably; managed changes expressible as increments are still supported. There is no host or data migration.
- Log budgets are 256 MiB combined scanned data, 4 MiB per record, 100,000 retained records and at most 32 trace files. Readers do not assume event order within a file or chase appended bytes. An unreadable file (apart from absent optional logs), complete malformed row, observed replacement or exhausted budget aborts tuning rather than yielding a partial snapshot. Runtime file and daemon writes are not atomic across processes.

## Reproduce

Use an isolated network namespace, a read-only source tree, and an isolated writable `/tmp`/HOME. The declared manifest has no test or build scripts. Run `node --test` and `bun test`; the benchmark drives the real hooks module and substitutes only CLI transport and generated logs. With `git archive` of the base unpacked into `$BASE_DIR`, run both `node benchmark-tick.mjs "$BASE_DIR" 15` and `node benchmark-tick.mjs . 15`, then repeat using `bun`. `/usr/bin/time` gives process-tree CPU for the invocation, including fixture setup and one untimed warm-up; `process.cpuUsage()` measures the parent per tick, not CLI processes.

Synthetic stable workload: 89 groups, 211 member references, 43 unchanged and 46 manual skips. Both versions: 44 group reads and zero group writes. The 15 samples per runtime exclude the first tick. The fixture pads utilization logs to phase-one size; it is not a replay of production traffic or a healthy/mixed scoring benchmark. Timing is illustrative rather than a host performance claim.

| Runtime | Wall P95, ms | Parent CPU P50, ms | Invocation CPU, s | Peak RSS, KiB |
| --- | ---: | ---: | ---: | ---: |
| Node 22.22.1 | 501.2 → 424.4 | 397.0 → 248.9 | 9.59 → 7.40 | 554476 → 259628 |
| Bun 1.4.4 | 278.6 → 242.3 | 158.8 → 127.1 | 5.10 → 4.56 | 321484 → 175904 |

Syscall trace of two ticks confirms one usage read instead of two per tick, one trace read in both versions, and one ordinary state rename instead of two. Logical fixture bytes scanned per tick: 71,094,270 → 48,817,110 (−31.3%). This is not a measure of physical disk I/O. Pause checkpoints remain separate.

Not passed or not measured: at most three host reads, 50% wall P95 reduction, 25% per-tick CPU reduction including real host and CLI, exact-host integration, independent review, sustained load, and online attempts/success metrics. No deployment or push.
