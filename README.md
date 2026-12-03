# SolidJS vs React Nested UI Benchmark

This project compares SolidJS and React performance for deeply nested UI workloads, with a fairness-first protocol inspired by js-framework-benchmark.

## Quick start

```
npm install
npm test                 # correctness tests (about 1 minute)
npm run metrics          # builds, serves, and measures the full matrix (about 8 minutes)
npm run report           # writes a new analysis/<timestamp>/ folder under the newest measured report
```

Quick try (one run, one condition plus Control, under a minute): `npm run metrics -- --suiteRuns=1 --framework=Solid --variant=optimized --scenario=deep-leaf-updates`. Correctness only: `npm run metrics -- --verifyOnly`. Commit your changes before a thesis run; the report records the git commit and warns about uncommitted changes.

## Share or reproduce results

- Results are written to `bench/results/<timestamp>/`, which git ignores. To share a run, zip that whole folder (`chrome-metrics-report.json`, `summary.md`, `summary.csv`, `*.trace.json.gz`, and `source.patch`/`source-untracked/` if present) and quote the commit in `configuration.source.gitCommit`.
- To reproduce: `git checkout <commit>`, `npm ci`, `npm run metrics -- --suiteRuns=10 --saveTraces`, then `npm run report -- bench/results/<new timestamp>`.
- Browser: on Windows the runner uses the installed Google Chrome; on macOS and Linux it uses Puppeteer's bundled Chrome unless `CHROME_EXECUTABLE_PATH` is set. The version is recorded in the report; results from different browser versions or machines are not directly comparable.

## Requirements and setup

- Node.js `^20.19.0` or `>=22.12.0` (required by Vite 8)
- `npm install` (Puppeteer downloads its own Chrome build during install; on Windows the runner prefers an installed Google Chrome, or set `CHROME_EXECUTABLE_PATH`)

## Browser UI

For looking at and checking the benchmark, not for thesis numbers.

- Quick look (development build, distorted timings): `npm start` (same as `npm run dev`), then open http://localhost:5173.
- Production-like timings: `npm run build`, then `npm run preview -- --port 4174`, then open http://localhost:4174. Use a port other than 4173, because `npm run metrics:chrome` refuses to start while 4173 is in use.
- Set Warmup, Iterations, and Suite Runs, then click **Run Comparison**. **Export JSON** saves aggregates and raw warm-up/measured records. **Debug visual mode** shows the trees updating live but caps the runs.
- Suite Runs in the UI repeat the matrix in the same page without reloading and pool the latencies, so they are not independent. The default of 1 is deliberate; thesis results use the 10 repeated runs of `npm run metrics:chrome` (fresh page load per pass).
- The UI has no Control condition and collects no task-time, trace, or heap metrics; those are only in the Chrome report.

## Nested research scenarios

Each scenario has a fixed default tree shape (depth × breadth). Supplementary CLI overrides are described below; scenario keys remain unchanged.

- Deep tree updates (100 × 1)
- Root value updates (7 × 3, key `root-update-propagation`): repeated root-value updates in a nested tree; only the root's displayed value changes; no framework Context API is used
- Partial subtree invalidation (8 × 3)
- Controlled mixed update patterns (7 × 3)

## Implementation variants

- React baseline: straightforward recursive rendering
- React optimized: `React.memo`, `useMemo`, and `useCallback`
- Solid baseline: single-root signal with immutable tree updates, rendered through `<Index>`
- Solid optimized: decomposed node-level signals with `createMemo`; its child structure is fixed after mount and rendered by direct mapping, while subtree operations update node signals inside one `batch()`, so each operation propagates once
- Control (Chrome runner only): the same markup rendered with plain DOM that ignores every update; it measures the harness overhead floor

## Scripts

- `npm start` / `npm run dev`: start local app (development build; use for debugging only, not for thesis timings)
- `npm run build`: type-check and production build
- `npm run preview`: preview production build
- `npm run test`: run test suite once
- `npm run test:watch`: run tests in watch mode
- `npm run metrics:chrome` (alias `npm run metrics`): run Puppeteer + CDP and trace metric capture against the production build
- `npm run report [-- <results folder>]`: write a separate `analysis/<timestamp>/` with summary and audit outputs (default: newest report with measurements). Original reports, traces and summaries are never overwritten or moved. Block reports get dedicated block summaries.

## Automated Chrome Metrics Capture

This project includes `bench/chrome-metrics.mjs`, a Puppeteer-based runner that collects:

- In-app benchmark aggregates (median, IQR, mean, p95, ops/s) per suite run, plus the distribution of per-run medians across runs
- Raw operation records of both passes (`rawMeasurements` primary, `capturedRawMeasurements` traced)
- A correctness pass in a separate browser launch: every rendered label and the tree structure checked after each `apply()` against an independent oracle, before any measurement; MutationObserver counts are reported as DOM-write diagnostics and do not determine correctness
- A final-state DOM check per measured pass (`domMatchesModel`), after all of its measurement endpoints
- Provenance: git commit, `git status` entries, tracked diff (`source.patch`), untracked files (copied and hashed), tool versions, configuration-file hashes, and hashes of the served bundle
- Condition-level CDP `TaskDuration` delta and the summed captured `apply()` latency, reported side by side
- Trace metrics inside a window delimited by page `performance.mark` events: renderer-main-thread union time of rendering events and, separately, GC events; inclusive per-name sums by thread group; `Tracing.tracingComplete.dataLossOccurred` per run
- CPU time of browser processes present at both CPU samples, with raw samples and lifecycle flags for processes seen at only one sample
- CDP memory metrics (`JSHeapUsedSize`, `JSHeapTotalSize`) after a forced garbage collection
- Observed `performance.now()` resolution and the number of latencies at or below it
- Per-run medians split by operation kind (point vs subtree)

The default executes 10 repeated suite runs per condition in one browser session (they share the browser process, so they are not independent samples), each with 5 warm-up and 25 measured operations, including a Control condition per scenario. Runs are interleaved (all conditions for run 1, then run 2, ...) in a seeded shuffled order, and the page is reloaded before every condition and before its traced pass. A full matrix takes about 8 minutes.

Steps:

1. Run `npm run metrics:chrome`. It runs `vite build`, starts `vite preview` on port 4173, and stops it at the end. If port 4173 is already in use, it stops with an error so an outdated build is never measured by accident.
2. To measure a server you started yourself, pass `--url=...` (the report records `buildMode` and warns when it is not `production`).
3. Run `npm run report` to get the summary tables: run-level medians (median, IQR, and every run in execution order), within-run statistics (median, IQR, mean, p95, 1000/mean calculated per run before aggregation), captured-pass trace, CPU, and heap metrics with across-run IQRs, and the correctness pass. Every table states its n. Raw-record timer-floor counts use a fixed 1 ns numerical tolerance, with separate exact zeros and per-kind denominators. Flags are `*` for >0 and <=10%, `**` for >10%, none for zero; descriptive warnings, not statistical tests or proof of timing accuracy. A separate audit compares strict original and corrected counts/flags for both passes.

If a run fails part-way, the conditions finished so far are still saved, marked `"incomplete": true`, and the preview server is always stopped.

Flags (all optional, `--name=value`; `npm run metrics:chrome -- --help` lists them; unknown flags are rejected):

| Flag                        | Default                                    | Meaning                                                           |
| --------------------------- | ------------------------------------------ | ----------------------------------------------------------------- |
| `--url`                     | build + preview on `http://127.0.0.1:4173` | Benchmark page URL of a server you started                        |
| `--autoStartServer`         | `true`                                     | Build and start a preview server when `--url` is unreachable      |
| `--framework`               | all                                        | `React` or `Solid`                                                |
| `--variant`                 | all                                        | `baseline` or `optimized`                                         |
| `--scenario`                | all                                        | One scenario key, e.g. `controlled-patterns`                      |
| `--control`                 | `true`                                     | Include the Control condition                                     |
| `--suiteRuns`               | `10`                                       | Repeated runs per condition (one browser session)                 |
| `--shuffle` / `--seed`      | `true` / `1`                               | Seeded shuffle of condition order within each run                 |
| `--warmup` / `--iterations` | `5` / `25`                                 | Warm-up and measured operations                                   |
| `--blockLength`             | off                                        | Opt-in K-call block average; cannot combine with iterations or traces |
| `--depth` / `--breadth`     | scenario defaults                          | Supplementary shape, supply both; depth 2..300, breadth 1..8, <=50000 nodes |
| `--saveTraces`              | `false`                                    | Save gzipped Chrome trace files (`--saveTraces` alone also works) |
| `--verifyOnly`              | `false`                                    | Only run the in-browser correctness pass                          |
| `--chromeExecutablePath`    | auto                                       | Chrome binary (also `CHROME_EXECUTABLE_PATH`)                     |

Output:

- Report path: `bench/results/<timestamp>/chrome-metrics-report.json`
- Analysis (after `npm run report`): `bench/results/<timestamp>/analysis/<analysis timestamp>/summary.md`, `summary.csv`, `operation-kinds.json`, `timer-floor-audit.md/json`; blocks instead have `block-summary.md/json`
- Optional trace files: `bench/results/<timestamp>/*.trace.json.gz`
- With uncommitted changes: `source.patch` and `source-untracked/` next to the report

`npm run report` supports protocol-2+ raw reports; older reports keep their original summaries. New captures identify supplementary protocol 4; October measurements remain protocol 3.

## October Audit And Supplementary Runs

The reported experiment is revision `2cc0d9b3effa799418156ffbdae4256607b08d8b`, folder `bench/results/2026-10-21T12-15-26-549Z`, ten repetitions, 5 warm-up + 25 measured operations per pass, untraced individual timing plus a separate traced/frame-paced pass. Do not describe new analysis or new runs as this experiment.

```powershell
npm run report -- bench/results/2026-10-21T12-15-26-549Z
```

The audit corrects four primary whole-condition counts: Solid baseline root 67 -> 69, Solid optimized root 185 -> 190, Solid optimized mixed 74 -> 76, root Control 246 -> 247 (each /250). Four captured Control counts also change; no condition, operation-kind or per-run flags change. Zeros and raw latencies are unchanged. Mixed framework subtree operations have no floor observations; Solid optimized point operations have 76/190, not a whole-condition denominator of 250. Exact results and hashes are in CONTEXT.md and generated audit files.

On the original machine, review/commit this supplementary implementation separately, run `npm ci`, close unrelated workloads, match the October power/OS/browser settings where possible and record any differences. The runner records current dependency, browser, machine and source provenance; the October bundle is not silently reused. Run commands sequentially with port 4173 free, all framework variants and Control included:

```powershell
# Block sensitivity at the original mixed-workload shape
npm run metrics:chrome -- --scenario=controlled-patterns --blockLength=200 --warmup=5 --suiteRuns=10
# Matched K, larger tree (a separate supplementary condition)
npm run metrics:chrome -- --scenario=controlled-patterns --depth=8 --breadth=3 --blockLength=200 --warmup=5 --suiteRuns=10
# Optional size sensitivity using original individual timing and tracing
npm run metrics:chrome -- --scenario=controlled-patterns --depth=8 --breadth=3 --iterations=25 --warmup=5 --suiteRuns=10 --saveTraces
# After EACH command, substitute its printed result folder
npm run report -- bench/results/REPLACE_WITH_NEW_RESULT_FOLDER
```

Blocks use one fresh page/mount per repetition, continuous warm-up then K pre-generated operations, and only two clock reads. Point values are `step + 1` instead of October's `step` (subtree deltas remain +1), guaranteeing changing values even with zero warm-up. Each React call still has its own `flushSync`; Solid's per-operation batch scope is unchanged. No outer batch, per-operation measurement records, tracing or CDP Performance instrumentation are added. Correctness is checked in a separate browser first, and final labels after timing. Reports give K, total elapsed time, `blockAverageMs`, actual point/subtree counts, repetition/order, workload targets and full provenance, not individual-operation medians/p95s. A block average includes loop overhead and does not recover the latency distribution or establish sub-tick timing accuracy.

Tree metadata records total nodes, target depth and affected subtree size for every scheduled operation. Larger total size does not necessarily increase root-only signal-update work; controlled depth 7 -> 8 also keeps the affected mid-depth subtree size at 121 nodes despite tripling total nodes. Do not infer update work from total size alone. No CPU throttling is implemented. Larger-tree performance experiments above have **not** been run; small production-browser integration checks are not thesis evidence. Deep-tree baseline explanations remain hypotheses for separate diagnostics; adapters and the shared update algorithm have not been optimized or rewritten.

## Documentation

- `PERFORMANCE_PROTOCOL.md`: measurement procedure, metric definitions, and analysis guidance
- `FAIRNESS_SPEC.md`: fairness rules, adapter contract, and AI ethics rules
- `CONTEXT.md`: important prompts and the decision log
