import fs from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import {
  describeRuns,
  auditTimerFloor,
  classifyTimerFloor,
  timerFloorByKind,
  timerFloorToleranceMs,
  describeSpread,
  summarizeByOperationKind,
} from "./report-utils.mjs";

const resultsRoot = path.join(process.cwd(), "bench", "results");
const reportFileName = "chrome-metrics-report.json";
// Above this share of latencies at the timer floor, medians are quantised to timer ticks.
const timerLimitedShare = 0.1;
// Descriptive flag for CPU spikes; no observation is excluded.
const cpuFlagFactor = 2;

async function resolveReportPath(input) {
  if (input) {
    const stat = await fs.stat(input);
    return stat.isDirectory() ? path.join(input, reportFileName) : input;
  }

  const folders = (await fs.readdir(resultsRoot, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory() && entry.name !== "archived")
    .map((entry) => entry.name)
    .sort()
    .reverse();
  // Without an argument, skip older protocols and correctness-only (--verifyOnly) reports.
  for (const folder of folders) {
    const candidate = path.join(resultsRoot, folder, reportFileName);
    const parsed = await fs
      .readFile(candidate, "utf-8")
      .then(JSON.parse, () => null);
    if ((parsed?.protocolVersion ?? 1) >= 2 && parsed.records?.length > 0) {
      return candidate;
    }
  }
  throw new Error(
    `No protocol-2+ ${reportFileName} with measurements found under ${resultsRoot}. Run npm run metrics first, or pass a results folder.`,
  );
}

const reportPath = await resolveReportPath(process.argv[2]);
const reportBytes = await fs.readFile(reportPath);
const report = JSON.parse(reportBytes.toString("utf-8"));
const analysisStamp = new Date().toISOString().replace(/[:.]/g, "-");
const outputDir = path.join(path.dirname(reportPath), "analysis", analysisStamp);
if ((report.protocolVersion ?? 1) < 2) {
  throw new Error(
    `${reportPath} predates protocol 2 (different CPU and trace definitions, no correctness pass); its existing summary files are left unchanged.`,
  );
}
await fs.mkdir(outputDir, { recursive: true });
const provenance = {
  analyzedAt: new Date().toISOString(),
  input: path.relative(process.cwd(), reportPath),
  inputSha256: createHash("sha256").update(reportBytes).digest("hex"),
  measuredRevision: report.configuration.source.gitCommit,
  analysisVersion: "timer-floor-audit-v1",
  analysisRevision: spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf-8" }).stdout?.trim() ?? null,
  analysisDiffSha256: createHash("sha256").update(spawnSync("git", ["diff", "HEAD"], { maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").digest("hex"),
  analysisFiles: await Promise.all(["bench/report.mjs", "bench/report-utils.mjs"].map(async (file) => ({ file, sha256: createHash("sha256").update(await fs.readFile(file)).digest("hex") }))),
  timerFloorToleranceMs,
};
if (report.measurementMode === "block-average") {
  const blocks = report.records.flatMap((record) => record.runs);
  const lines = ["# Supplementary Block Averages", "", JSON.stringify(provenance), "",
    "One row per block execution, not individual-operation latency medians or p95s. Repetitions share one browser session and are not independent samples.", "",
    ...(report.incomplete ? [`INCOMPLETE: ${report.error}`, ""] : []),
    "| Scenario | Framework | Variant | Run | K | Total ms | Block average ms/op | Point | Subtree | Correct |",
    "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
    ...blocks.map((block) => `| ${[block.scenario, block.framework, block.variant, block.run, block.blockLength, block.totalMs, block.blockAverageMs, block.operationCounts.point, block.operationCounts.subtree, block.domMatchesModel].join(" | ")} |`),
    "", `Separate correctness pass: ${report.correctness.passed ? "passed" : "FAILED; do not use measurements"}.`,
  ];
  await fs.writeFile(path.join(outputDir, "block-summary.md"), lines.join("\n"), { flag: "wx" });
  await fs.writeFile(path.join(outputDir, "block-summary.json"), JSON.stringify({ provenance, blocks }, null, 2), { flag: "wx" });
  console.log(`Saved supplementary block summary in ${outputDir}`);
  process.exit(0);
}
const audit = auditTimerFloor(report);
await fs.writeFile(path.join(outputDir, "timer-floor-audit.json"), JSON.stringify({ provenance, rows: audit }, null, 2), { flag: "wx" });
await fs.writeFile(path.join(outputDir, "timer-floor-audit.md"), [
  "# Timer-Floor Reanalysis", "", JSON.stringify(provenance), "",
  "Original = raw measured durations <= recorded minimum step, without tolerance. Recalculated = step + 0.000001 ms (1 ns). Exact zeros remain separate. Stored counts are included for comparison, never used for recalculation. Flags: none for zero, * for (0,10%], ** for >10%. Descriptive only, not a statistical test or evidence of timing accuracy. Pooled counts describe observations, not independent samples; per-run counts are in JSON. Both passes are audited separately.", "",
  "| Scenario | Framework | Variant | Pass | Kind | Stored | Original | Recalculated | n | Zeros | Old flag | New flag |",
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |",
  ...audit.map((row) => `| ${[row.scenario, row.framework, row.variant, row.pass, row.kind, row.storedCount ?? "n/a", row.original.count, row.recalculated.count, row.recalculated.total, row.recalculated.zeros, row.original.flag || "none", row.recalculated.flag || "none"].join(" | ")} |`),
  "", `${audit.filter((row) => row.countChanged).length} rows change count; ${audit.filter((row) => row.flagChanged).length} rows change flag. Rows include all-operations and per-kind views, not disjoint samples.`,
].join("\n"), { flag: "wx" });
const scenarioLabel = (key) =>
  report.configuration.scenarios?.find((scenario) => scenario.key === key)
    ?.label ?? key;
const cpuOfType = (run, type) =>
  run.cpuMetrics.bothEndpoints
    .filter((entry) => entry.type === type)
    .reduce((sum, entry) => sum + entry.cpuTimeDeltaMs, 0);
// CSV columns name, nameQ1, nameQ3, nameIqr, each followed by the unit.
const spreadFields = (name, unit, stats) => ({
  [`${name}${unit}`]: stats.median,
  [`${name}Q1${unit}`]: stats.q1,
  [`${name}Q3${unit}`]: stats.q3,
  [`${name}Iqr${unit}`]: stats.iqr,
});

const rows = report.records.map((record) => {
  // Runs of one condition execute in run order, so this is also their execution order.
  const runs = [...record.runs].sort((a, b) => a.run - b.run);
  const { depth, breadth, iterations } = runs[0].aggregate.options;
  const describe = (select) => describeSpread(runs.map(select));
  const runMedians = describe((run) => run.aggregate.medianMs);
  const withinRunMean = describe((run) => run.aggregate.meanMs);
  const reciprocalMeanApplyLatency = describe((run) =>
    run.aggregate.meanMs > 0 ? 1000 / run.aggregate.meanMs : null,
  );
  const capturedRunMedians = describe((run) => run.capturedAggregate.medianMs);
  const capturedApplyTotal = describe((run) => run.capturedAggregate.totalMs);
  const taskDuration = describe((run) => run.cdpMetrics.taskDurationMs);
  const trace = (select) =>
    describe((run) => (run.traceMetrics.valid ? select(run) : null));
  const rendererMainRenderingUnion = trace(
    (run) => run.traceMetrics.rendererMainRenderingUnionMs,
  );
  const rendererMainGcUnion = trace(
    (run) => run.traceMetrics.rendererMainGcUnionMs,
  );
  const postGcHeap = describe((run) => run.cdpMetrics.jsHeapUsedMb);
  const cpu = describe((run) => run.cpuMetrics.bothEndpointsCpuTimeMs);
  const measured = runs.flatMap((run) =>
    run.rawMeasurements.filter((entry) => entry.phase === "measured"),
  );
  const atOrBelowTimerResolution = classifyTimerFloor(measured, report.configuration.environment.timerResolutionMs).count;
  const dataLoss = (value) =>
    runs.filter(
      (run) => (run.traceMetrics.dataLossOccurred ?? "unknown") === value,
    ).length;

  return {
    scenario: record.scenario,
    scenarioLabel: scenarioLabel(record.scenario),
    framework: record.framework,
    variant: record.variant,
    shape: `${depth}x${breadth}`,
    runs: runs.length,
    operationsPerRun: iterations,
    medianOfRunMediansMs: runMedians.median,
    runMedianQ1Ms: runMedians.q1,
    runMedianQ3Ms: runMedians.q3,
    runMedianIqrMs: runMedians.iqr,
    runMediansMs: runs.map((run) => run.aggregate.medianMs),
    withinRunMedianMs: runMedians.median,
    withinRunIqrMs: describe((run) => run.aggregate.iqrMs).median,
    withinRunMeanMs: withinRunMean.median,
    withinRunP95Ms: describe((run) => run.aggregate.p95Ms).median,
    ...spreadFields(
      "reciprocalMeanApplyLatency",
      "PerSecond",
      reciprocalMeanApplyLatency,
    ),
    measuredOperations: measured.length,
    zeroLatencyCount: measured.filter((entry) => entry.updateLatencyMs === 0)
      .length,
    atOrBelowTimerResolution,
    timerFloorAffected: atOrBelowTimerResolution > 0,
    timerLimited:
      atOrBelowTimerResolution / measured.length > timerLimitedShare,
    ...spreadFields("capturedMedianOfRunMedians", "Ms", capturedRunMedians),
    ...spreadFields("capturedApplyTotal", "Ms", capturedApplyTotal),
    ...spreadFields("taskDuration", "Ms", taskDuration),
    ...spreadFields(
      "rendererMainRenderingUnion",
      "Ms",
      rendererMainRenderingUnion,
    ),
    ...spreadFields("rendererMainGcUnion", "Ms", rendererMainGcUnion),
    validTraceRuns: runs.filter((run) => run.traceMetrics.valid).length,
    traceDataLossTrue: dataLoss(true),
    traceDataLossFalse: dataLoss(false),
    traceDataLossUnknown: dataLoss("unknown"),
    ...spreadFields("jsHeapUsed", "MiB", postGcHeap),
    ...spreadFields("bothEndpointsCpuTime", "Ms", cpu),
    bothEndpointsCpuTimeMaxMs: cpu.max,
    cpuFlaggedRuns: runs.filter(
      (run) =>
        run.cpuMetrics.bothEndpointsCpuTimeMs > cpuFlagFactor * cpu.median,
    ).length,
    runCpuMs: runs.map((run) => run.cpuMetrics.bothEndpointsCpuTimeMs),
    runGpuProcessCpuMs: runs.map((run) => cpuOfType(run, "GPU")),
    runsWithProcessChanges: runs.filter(
      (run) => !run.cpuMetrics.sameProcessesAtBothEndpoints,
    ).length,
    domMismatchRuns: runs.filter((run) => run.domMatchesModel === false).length,
  };
});

// Mixed scenarios only: one summary hides cheap point updates and costly subtree updates.
const kindRows = report.records.flatMap((record) => {
  const perRun = record.runs.map((run) =>
    summarizeByOperationKind(run.rawMeasurements),
  );
  const kinds = Object.keys(perRun[0]);
  return kinds.length < 2
    ? []
    : kinds.map((kind) => ({
        scenarioLabel: scenarioLabel(record.scenario),
        framework: record.framework,
        variant: record.variant,
        kind,
        runs: perRun.length,
        operationsPerRun: perRun[0][kind].count,
        operationsPerRunActual: perRun.map((run) => run[kind]?.count ?? 0),
        floor: timerFloorByKind(record.runs.flatMap((run) => run.rawMeasurements), report.configuration.environment.timerResolutionMs)[kind],
        medianLatencyMs: describeRuns(perRun.map((run) => run[kind].medianMs))
          .median,
        p95LatencyMs: describeRuns(perRun.map((run) => run[kind].p95Ms)).median,
      }));
});

const fixed = (value, digits) =>
  value === null || value === undefined ? "–" : value.toFixed(digits);
const spreadCell = (row, name, unit, digits) =>
  `${fixed(row[`${name}${unit}`], digits)} [${fixed(row[`${name}Q1${unit}`], digits)}–${fixed(row[`${name}Q3${unit}`], digits)}]; ${fixed(row[`${name}Iqr${unit}`], digits)}`;

function markdownTable(headers, lines) {
  return [
    `| ${headers.join(" | ")} |`,
    `| ${headers.map(() => "---").join(" | ")} |`,
    ...lines.map((cells) => `| ${cells.join(" | ")} |`),
  ].join("\n");
}

function csv(records) {
  if (records.length === 0) {
    return "";
  }
  const headers = Object.keys(records[0]);
  const cell = (value) =>
    Array.isArray(value) ? value.join(";") : (value ?? "");
  return [
    headers.join(","),
    ...records.map((record) =>
      headers.map((header) => cell(record[header])).join(","),
    ),
  ].join("\n");
}

const environment = report.configuration.environment;
const timerStepUs = fixed(environment.timerResolutionMs * 1000, 1);
const { source, servedFiles } = report.configuration;
const { measured } = report.configuration.operationsPerCondition;
const runCounts = [...new Set(rows.map((row) => row.runs))].join("/");
const domMismatchRuns = rows.reduce((sum, row) => sum + row.domMismatchRuns, 0);
const label = (row) => [row.scenarioLabel, row.framework, row.variant];
const floorFlag = (row) =>
  row.timerLimited ? "\\*\\*" : row.timerFloorAffected ? "\\*" : "";
const range = (values) => `${Math.min(...values)}–${Math.max(...values)}`;
const maxRuns = Math.max(0, ...rows.map((row) => row.runs));
const runColumns = Array.from(
  { length: maxRuns },
  (_, index) => `Run ${index + 1}`,
);
const correctnessRows = report.correctness.results.map((result) => {
  const operations = result.steps.filter((step) => step.kind !== "mount");
  const total = (field) =>
    operations.reduce((sum, step) => sum + step[field], 0);
  return {
    ...result,
    scenarioLabel: scenarioLabel(result.scenario),
    operations: operations.length,
    unchangedSteps: operations
      .filter((step) => step.changedLabels === 0)
      .map((step) => step.step),
    changedLabels: range(operations.map((step) => step.changedLabels)),
    mutatedPills: range(operations.map((step) => step.mutatedPills)),
    unchangedPillsMutated: total("unchangedPillsMutated"),
    mutationsOutsidePills: total("mutationsOutsidePills"),
  };
});
const passedConditions = correctnessRows.filter((row) => row.passed).length;
const warmup = report.configuration.operationsPerCondition.warmup;
const stepList = (steps) =>
  steps.length === 0
    ? "none"
    : steps.length > 6
      ? `${steps.length} steps (all)`
      : steps.join(", ");

const markdown = [
  "# Benchmark summary",
  "",
  `Post-October analysis ${provenance.analyzedAt}; ${provenance.analysisVersion}. Raw report and original summaries are unchanged. Floor counts are recalculated from measured observations with a ${timerFloorToleranceMs} ms tolerance. Flags: * for >0 and <=10%, ** for >10%; descriptive, not a statistical test or proof of timing accuracy.`,
  ...(report.incomplete
    ? [
        `**Incomplete run:** stopped early (${report.error}); only finished conditions are included.`,
        "",
      ]
    : []),
  `Source: ${path.relative(process.cwd(), reportPath)} (SHA-256 ${createHash("sha256").update(reportBytes).digest("hex")}; protocol ${report.protocolVersion}, generated ${report.generatedAt}, ${report.buildMode} build, ${environment.browser}, ${environment.cpu}).`,
  `Source revision: ${source.gitCommit ?? "not recorded"}${source.uncommittedChanges ? ` plus uncommitted changes (${source.statusEntries.length} status entries; tracked diff SHA-256 ${source.trackedDiffSha256?.slice(0, 16) ?? "none"}, saved as ${source.trackedDiffFile ?? "–"}; ${source.untrackedFiles.length} untracked files copied and hashed)` : ", clean working tree"}.`,
  `Served files: ${servedFiles.files.map((file) => `${file.path} (SHA-256 ${file.sha256.slice(0, 16)})`).join(", ")}; page scripts among them: ${servedFiles.pageScriptsHashed ? "yes" : "no"}.`,
  `Correctness pass (separate browser launch, DOM checked after every apply() before yielding): ${passedConditions}/${correctnessRows.length} conditions passed. Post-measurement final-state check: ${domMismatchRuns === 0 ? "matched in every measured pass" : `**failed in ${domMismatchRuns} run(s); those conditions are invalid (FAIRNESS_SPEC rule 7)**`}.`,
  `Design: ${runCounts} repeated runs per condition within one browser session (fresh page load per pass; repeated measurements, not independent fresh-process replications); ${warmup} warm-up and ${measured} measured operations per run; timer resolution ${timerStepUs} µs.`,
  "",
  `Statistics: nearest-rank quantiles, index ceil(p·n) − 1 of the n sorted values. For an even n this gives the lower median (n = 10 runs: value 5; n = 6 operations: value 3). Within a run (n = ${measured}): median = value ${Math.ceil(0.5 * measured)}, Q1 = value ${Math.ceil(0.25 * measured)}, Q3 = value ${Math.ceil(0.75 * measured)}, p95 = value ${Math.ceil(0.95 * measured)}. Across runs (n = ${maxRuns}): Q1 = value ${Math.ceil(0.25 * maxRuns)}, median = value ${Math.ceil(0.5 * maxRuns)}, Q3 = value ${Math.ceil(0.75 * maxRuns)}. No confidence intervals are reported: runs are repeated measurements within one session, so the coverage of a resampling interval is not established. Reciprocal mean latency is derived from apply() latency, not measured throughput; no speedup ratios are computed.`,
  "",
  "## Primary pass: run-level update latency (main descriptive evidence)",
  "",
  `n = runs per row; each value is one run's median of ${measured} measured latencies. Exact zeros (latency below the ${timerStepUs} µs timer step) are kept.`,
  "",
  markdownTable(
    [
      "Scenario",
      "Framework",
      "Variant",
      "Shape",
      "n runs",
      "Median of run medians ms",
      "Run-median Q1–Q3 ms",
      "Run-median IQR ms",
      "≤ timer res. (pooled ops)",
      "Exact zeros (pooled ops)",
    ],
    rows.map((row) => [
      ...label(row),
      row.shape,
      row.runs,
      `${fixed(row.medianOfRunMediansMs, 3)}${floorFlag(row)}`,
      `${fixed(row.runMedianQ1Ms, 3)}–${fixed(row.runMedianQ3Ms, 3)}`,
      fixed(row.runMedianIqrMs, 3),
      `${row.atOrBelowTimerResolution}/${row.measuredOperations}`,
      `${row.zeroLatencyCount}/${row.measuredOperations}`,
    ]),
  ),
  "",
  "### Individual run medians (ms, in execution order)",
  "",
  markdownTable(
    ["Scenario", "Framework", "Variant", ...runColumns],
    rows.map((row) => [
      ...label(row),
      ...row.runMediansMs.map((value) => fixed(value, 3)),
    ]),
  ),
  "",
  "## Primary pass: within-run statistics",
  "",
  `Each statistic is computed within one run (n = ${measured} measured operations) and summarised by the median across runs (n = runs). For 1000/mean, each run's mean is reciprocated first, then those derived values are summarised; it is not measured application throughput and is empty for a zero run mean. Primary timings bracket only each synchronous apply() call and proceed back-to-back; they do not wait for deferred rendering, layout, paint, or garbage collection, although synchronous work performed by apply() remains included.`,
  "",
  markdownTable(
    [
      "Scenario",
      "Framework",
      "Variant",
      "n runs",
      "medianMs",
      "iqrMs",
      "meanMs",
      "p95Ms",
      "1000/mean (1/s)",
    ],
    rows.map((row) => [
      ...label(row),
      row.runs,
      `${fixed(row.withinRunMedianMs, 3)}${floorFlag(row)}`,
      fixed(row.withinRunIqrMs, 3),
      `${fixed(row.withinRunMeanMs, 3)}${floorFlag(row)}`,
      fixed(row.withinRunP95Ms, 3),
      `${fixed(row.reciprocalMeanApplyLatencyPerSecond, 0)}${floorFlag(row)} [${fixed(row.reciprocalMeanApplyLatencyQ1PerSecond, 0)}–${fixed(row.reciprocalMeanApplyLatencyQ3PerSecond, 0)}; IQR ${fixed(row.reciprocalMeanApplyLatencyIqrPerSecond, 0)}]`,
    ]),
  ),
  "",
  `\\* More than zero but no more than ${timerLimitedShare * 100}% of measured observations are at or below the timer step plus numerical tolerance; \\*\\* more than ${timerLimitedShare * 100}%. No flag when none qualify. Exact zeros are separate. These are descriptive warnings, not statistical tests or evidence of timing accuracy. Do not use timer-limited rows for precise comparisons or ratios.`,
  "",
  "## Captured (traced) pass: supporting metrics",
  "",
  "Median [Q1–Q3]; IQR is across runs. n = runs, except rendering/GC where n = runs with valid trace markers. A separate page load with tracing and CDP sampling and one frame wait after each measured operation; captured latency includes tracing overhead. Task ms (CDP TaskDuration between two Node-side samples) and captured apply total (sum of the 25 captured apply() latencies) are separate measurements over different windows; no difference between them is reported. Rendering and GC: lengths of interval unions of the named trace events on the renderer main thread inside the page-marker window; the rendering union can contain GC that ran inside a rendering event. Trace data loss counts runs by Tracing.tracingComplete.dataLossOccurred (true/false/unknown). Post-GC heap = CDP JSHeapUsedSize after a forced garbage collection that runs after the CPU, TaskDuration, and trace endpoints, with the tree still mounted.",
  "",
  markdownTable(
    [
      "Scenario",
      "Framework",
      "Variant",
      "n runs",
      "Captured median [Q1–Q3]; IQR ms",
      "Captured apply total [Q1–Q3]; IQR ms",
      "Task [Q1–Q3]; IQR ms",
      "Main-thread rendering union [Q1–Q3]; IQR ms",
      "Main-thread GC union [Q1–Q3]; IQR ms",
      "n valid traces",
      "Data loss true/false/unknown",
      "Post-GC heap MiB",
    ],
    rows.map((row) => [
      ...label(row),
      row.runs,
      spreadCell(row, "capturedMedianOfRunMedians", "Ms", 3),
      spreadCell(row, "capturedApplyTotal", "Ms", 2),
      spreadCell(row, "taskDuration", "Ms", 1),
      spreadCell(row, "rendererMainRenderingUnion", "Ms", 1),
      spreadCell(row, "rendererMainGcUnion", "Ms", 1),
      row.validTraceRuns,
      `${row.traceDataLossTrue}/${row.traceDataLossFalse}/${row.traceDataLossUnknown}`,
      spreadCell(row, "jsHeapUsed", "MiB", 2),
    ]),
  ),
  "",
  "## Captured pass: CPU time",
  "",
  `CPU = sum of cpuTime deltas of browser processes present at both CPU samples (a lower bound for the browser's CPU in the window; processes that start and exit between samples cannot be observed). n = runs; IQR is across runs. Flagged = runs above ${cpuFlagFactor} × the condition's median (descriptive; nothing excluded). GPU process = CPU time of Chrome's GPU process, not GPU hardware execution time.`,
  "",
  markdownTable(
    [
      "Scenario",
      "Framework",
      "Variant",
      "n runs",
      "Median [Q1–Q3] ms",
      "IQR ms",
      "Max ms",
      "Flagged runs",
      "Runs with process changes",
    ],
    rows.map((row) => [
      ...label(row),
      row.runs,
      `${fixed(row.bothEndpointsCpuTimeMs, 1)} [${fixed(row.bothEndpointsCpuTimeQ1Ms, 1)}–${fixed(row.bothEndpointsCpuTimeQ3Ms, 1)}]`,
      fixed(row.bothEndpointsCpuTimeIqrMs, 1),
      fixed(row.bothEndpointsCpuTimeMaxMs, 1),
      row.cpuFlaggedRuns,
      row.runsWithProcessChanges,
    ]),
  ),
  "",
  "### CPU per run (ms, in execution order): total (GPU process)",
  "",
  markdownTable(
    ["Scenario", "Framework", "Variant", ...runColumns],
    rows.map((row) => [
      ...label(row),
      ...row.runCpuMs.map(
        (value, index) =>
          `${value > cpuFlagFactor * row.bothEndpointsCpuTimeMs ? "**" : ""}${fixed(value, 0)} (${fixed(row.runGpuProcessCpuMs[index], 0)})${value > cpuFlagFactor * row.bothEndpointsCpuTimeMs ? "**" : ""}`,
      ),
    ]),
  ),
  ...(kindRows.length > 0
    ? [
        "",
        "## Primary pass: latency by operation kind",
        "",
        "Latency = median across runs of each run's per-kind median. The p95 is also computed within each run first, then summarised across runs. Operation denominators and floor/zero counts are derived from raw measured records of that kind only, not inherited from the whole condition. Pooled counts are descriptive, not independent samples.",
        "",
        markdownTable(
          [
            "Scenario",
            "Framework",
            "Variant",
            "Kind",
            "n runs",
            "Ops in each run",
            "Latency ms",
            "Within-run p95, median across runs ms",
            "Floor / actual n",
            "Zeros / actual n",
          ],
          kindRows.map((row) => [
            ...label(row),
            row.kind,
            row.runs,
            row.operationsPerRunActual.join(", "),
            `${fixed(row.medianLatencyMs, 3)}${row.floor.flag.replaceAll("*", "\\*")}`,
            fixed(row.p95LatencyMs, 3),
            `${row.floor.count}/${row.floor.total}`,
            `${row.floor.zeros}/${row.floor.total}`,
          ]),
        ),
      ]
    : []),
  "",
  "## Correctness pass: DOM changes per operation",
  "",
  `n = operations checked per condition (warm-up steps 1–${warmup} and measured steps ${warmup + 1}–${warmup + measured}). Changed labels = labels the oracle expects to change; mutated pills = pills with a MutationObserver record; unchanged pills mutated = DOM writes to pills whose expected label did not change. Unchanged steps are listed below: the October schedule starts with a 0-to-0 point update in deep-leaf, Root Value Updates and controlled patterns (warm-up under the original 5/25 configuration). Control applies no updates, so all its steps have no label changes.`,
  "",
  markdownTable(
    [
      "Scenario",
      "Framework",
      "Variant",
      "n ops checked",
      "Passed",
      "Steps without label changes",
      "Changed labels (min–max)",
      "Mutated pills (min–max)",
      "Unchanged pills mutated (total)",
      "Mutations outside pills (total)",
    ],
    correctnessRows.map((row) => [
      ...label(row),
      row.operations,
      row.passed ? "yes" : "**no**",
      stepList(row.unchangedSteps),
      row.changedLabels,
      row.mutatedPills,
      row.unchangedPillsMutated,
      row.mutationsOutsidePills,
    ]),
  ),
  "",
].join("\n");

await fs.writeFile(path.join(outputDir, "operation-kinds.json"), JSON.stringify(kindRows, null, 2), { flag: "wx" });
await fs.writeFile(path.join(outputDir, "summary.csv"), csv(rows), "utf-8");
await fs.writeFile(path.join(outputDir, "summary.md"), markdown, "utf-8");
// Some Windows consoles garble non-ASCII; the written files stay UTF-8.
console.log(
  markdown
    .replaceAll("µ", "u")
    .replaceAll("–", "-")
    .replaceAll("−", "-")
    .replaceAll("≤", "<=")
    .replaceAll("†", "*")
    .replaceAll("°", "^")
    .replaceAll("·", "*"),
);
console.log(`Saved summary.csv and summary.md in ${outputDir}`);
