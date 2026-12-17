import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdirSync, mkdtempSync, existsSync, writeFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadEnvIfPresent } from "../src/config/env.mjs";
import {
  classifyIssueRisk,
  validatePatchScope,
  isTestFilePath,
  isMatchingTestFile,
  extractFileStem,
} from "../src/config/policy.mjs";
import { NightGateMemoryStore } from "../src/memory/store.mjs";
import {
  evaluateAndRecordPromotion,
  verifyLedgerFile,
  runTestSoak,
  verifyPatchWithGate,
  inspectWorktreeScope, getWorktreeTouchedFiles,
  computeWorktreeDiffHash,
  ensureGitHubLabel,
  createOrFindDraftPr,
  promotePullRequest,
  blockPullRequest,
} from "../src/gate/sonar-gatekeeper.mjs";
import {
  generateMorningReport,
  escapeHtml,
  resolveCliShiftDir,
  parseReportCliArgs,
  isPromotedLedgerEntry,
  collectTirionStats,
} from "../src/report/morning-report.mjs";
import {
  runOrResumeIssueWorkflow, resolveBaseStartRef,
  isCheckpointTerminal,
  loadIncompleteCheckpoint,
  isIssueCompleted,
  hasEffect,
  appendJsonLine,
} from "../src/workflow/shift-workflow.mjs";
import {
  runNightShift,
  prioritizeCandidateIssues,
  parseShiftCliArgs,
  runOriginMainBaselineSoak,
} from "../src/shift-runner.mjs";
import { resolveSafeBinary, safeExecFileSync, resolveSafePath, validateRunDir } from "../src/utils/safe-exec.mjs";
import {
  createTirionWorkerProfile,
  parseTirionEvidence,
  buildPatchContractPrompt,
  sanitizeLogOutput,
} from "../src/workers/tirion-mechanic.mjs";
import {
  authHeaders,
  checkVortexStatus,
  fetchOpenIssues,
  fetchSecurityHotspots,
  fetchQualityGateStatus,
  waitForBranchQualityGate,
  waitForPullRequestQualityGate,
} from "../src/connectors/sonarqube.mjs";

function initFixtureGitRepo(repoDir, { bugFixed = false } = {}) {
  mkdirSync(join(repoDir, "src"), { recursive: true });
  mkdirSync(join(repoDir, "test"), { recursive: true });
  writeFileSync(
    join(repoDir, "package.json"),
    JSON.stringify({ name: "fixture", version: "1.0.0", type: "module", scripts: { test: "node --test test/*.test.mjs" } })
  );
  writeFileSync(
    join(repoDir, "src", "calc.mjs"),
    bugFixed ? "export function add(a, b) {\n  return a + b;\n}\n" : "export function add(a, b) {\n  return a - b;\n}\n"
  );
  writeFileSync(
    join(repoDir, "test", "calc.test.mjs"),
    'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/calc.mjs";\ntest("add", () => { assert.equal(add(2, 3), 5); });\n'
  );
  safeExecFileSync("git", ["init"], { cwd: repoDir, stdio: "ignore" });
  safeExecFileSync("git", ["config", "user.name", "Tester"], { cwd: repoDir, stdio: "ignore" });
  safeExecFileSync("git", ["config", "user.email", "tester@nightgate.local"], { cwd: repoDir, stdio: "ignore" });
  safeExecFileSync("git", ["add", "."], { cwd: repoDir, stdio: "ignore" });
  safeExecFileSync("git", ["commit", "-m", "initial fixture"], { cwd: repoDir, stdio: "ignore" });
}

test("loadEnvIfPresent loads .env without overwriting existing vars", (t) => {
  const tmpDir = join(tmpdir(), "test-env-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const envPath = join(tmpDir, ".env");
  writeFileSync(envPath, '# comment\nFOO=bar\nQUOTED="hello world"\nEXISTING=from-file\nBADLINE\n');
  const target = { EXISTING: "keep-me" };
  const loaded = loadEnvIfPresent(envPath, target);

  assert.equal(loaded, 2);
  assert.equal(target.FOO, "bar");
  assert.equal(target.QUOTED, "hello world");
  assert.equal(target.EXISTING, "keep-me");
  assert.equal(loadEnvIfPresent(join(tmpDir, "missing.env"), target), 0);
});

test("Policy risk classification", () => {
  const blockedRes = classifyIssueRisk({ filePath: "src/auth/jwt-middleware.ts", type: "CODE_SMELL" });
  assert.equal(blockedRes.action, "BLOCKED_FOR_HUMAN");

  const autoFixRes = classifyIssueRisk({ filePath: "src/billing/invoice-calculator.ts", type: "CODE_SMELL" });
  assert.equal(autoFixRes.action, "AUTO_FIX");

  const invalidRes = classifyIssueRisk(null);
  assert.equal(invalidRes.action, "BLOCKED_FOR_HUMAN");
});

test("NightGateMemoryStore persistence, quarantine, and summary", async (t) => {
  const tmpDir = join(tmpdir(), "test-mem-" + Date.now());
  const tmpFile = join(tmpDir, "test-memory-store.json");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const store1 = new NightGateMemoryStore(tmpFile);
  await store1.recordIssueOutcome({
    issueKey: "BUG-1",
    status: "BLOCKED_FOR_HUMAN",
    attempts: 1,
    reason: "Protected path",
  });
  await store1.recordIssueOutcome({
    issueKey: "BUG-SUP",
    status: "SUPERSEDED_BY_OPEN_PR",
    attempts: 1,
    reason: "Same file open PR",
  });

  const store2 = new NightGateMemoryStore(tmpFile);
  const history1 = await store2.getIssueHistory("BUG-1");
  assert.equal(history1.attempts, 1);
  assert.equal(history1.quarantined, true);
  assert.equal((await store2.shouldSkipIssue("BUG-1")).skip, true);
  assert.equal((await store2.shouldSkipIssue("BUG-SUP")).skip, true);

  await store2.recordFlakeObservation({
    testFile: "test/flaky.test.mjs",
    passedRuns: 2,
    totalRuns: 3,
    cycleId: "cycle-01",
  });
  await store2.recordIssueOutcome({
    issueKey: "BUG-2",
    status: "PROMOTED",
    attempts: 1,
    reason: "Fixed",
  });
  await store2.recordIssueOutcome({
    issueKey: "BUG-3",
    status: "REJECTED",
    attempts: 2,
    reason: "Failed",
  });

  const summary = await store2.getSummary();
  assert.equal(summary.promotedCount, 1);
  assert.equal(summary.blockedCount, 1);
  assert.equal(summary.suppressedCount, 1);
  assert.equal(summary.rejectedCount, 1);
  assert.equal(summary.flakeObservations, 1);
});

test("evaluateAndRecordPromotion enforces soak floor, verifies ledger integrity, and returns real seq/hash", (t) => {
  const tmpDir = join(tmpdir(), "test-ledger-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const okEval = evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-10",
    branchName: "nightgate/BUG-10",
    soakResult: { ok: true, passed: 3, total: 3, results: [] },
    sonarGateResult: { ok: true, gateStatus: "OK", ceTaskId: "ce-1" },
    policyCheck: { ok: true, reason: "Passed" },
    verifiedCommitSha: "deadbeef1234",
  });

  assert.equal(okEval.promoted, true);
  assert.equal(okEval.seq, 0);
  assert.equal(typeof okEval.hash, "string");
  assert.equal(okEval.hash.length, 64);
  assert.equal(okEval.verifiedCommitSha, "deadbeef1234");

  const errEval = evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-11",
    branchName: "nightgate/BUG-11",
    soakResult: { ok: true, passed: 3, total: 3, results: [] },
    sonarGateResult: { ok: false, gateStatus: "ERROR" },
    policyCheck: { ok: true, reason: "Passed" },
  });
  assert.equal(errEval.promoted, false);
  assert.equal(errEval.seq, 1);

  const ledgerCheck = verifyLedgerFile(join(tmpDir, "promotions.jsonl"));
  assert.equal(ledgerCheck.valid, true);
  assert.equal(ledgerCheck.entries.length, 2);

  // Malformed JSONL line must fail closed
  writeFileSync(join(tmpDir, "promotions.jsonl"), "{broken json\n", { flag: "a" });
  const corruptCheck = verifyLedgerFile(join(tmpDir, "promotions.jsonl"));
  assert.equal(corruptCheck.valid, false);
  assert.ok(corruptCheck.verification.reason.includes("Malformed JSONL line"));
});

test("soakRuns: 0 fails closed and cannot promote", async (t) => {
  assert.equal(verifyLedgerFile(null).valid, false);
  assert.equal(verifyLedgerFile("non-existent-file.jsonl").valid, false);

  const tmpDir = join(tmpdir(), "test-soak-floor-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const soakRes = runTestSoak({ worktreeDir: tmpDir, runs: 0 });
  assert.equal(soakRes.ok, false);
  assert.equal(soakRes.total, 0);

  const patchGateRes = await verifyPatchWithGate({
    runDir: tmpDir,
    worktreeDir: tmpDir,
    issueKey: "TEST-ZERO-SOAK",
    branchName: "main",
    policyCheck: { ok: true, reason: "Passed" },
    soakRuns: 0,
    mockGateResult: { ok: true, gateStatus: "OK" },
  });
  assert.equal(patchGateRes.promoted, false);

  const validPatchRes = await verifyPatchWithGate({
    runDir: tmpDir,
    worktreeDir: tmpDir,
    issueKey: "TEST-VALID-SOAK",
    branchName: "nightgate/TEST-VALID-SOAK",
    policyCheck: { ok: true, reason: "Passed" },
    existingSoakResult: { ok: true, passed: 3, total: 3, results: [] },
    mockGateResult: { ok: true, gateStatus: "OK" },
  });
  assert.equal(validPatchRes.promoted, true);
  assert.equal(typeof validPatchRes.seq, "number");
  assert.equal(typeof validPatchRes.hash, "string");
});

test("generateMorningReport is evidence-driven: UNKNOWN gate, baseline soak failures, and CLI parsing", (t) => {
  const tmpDir = join(tmpdir(), "test-report-honest-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(join(tmpDir, "tirion"), { recursive: true });

  writeFileSync(
    join(tmpDir, "tirion", "session1.jsonl"),
    JSON.stringify({ type: "usage", usage: { input_tokens: 10, output_tokens: 20 } }) + "\n"
  );

  // Record a baseline soak failure (2/3) and a suppressed duplicate-file event, with NO main quality gate check
  appendJsonLine(join(tmpDir, "shift.jsonl"), {
    ts: "2026-12-17T03:00:00.000Z",
    event: "shift_started",
    cyclesCount: 4,
  });
  appendJsonLine(join(tmpDir, "shift.jsonl"), {
    ts: "2026-12-17T03:01:00.000Z",
    event: "cycle_started",
    epochId: "cycle-01",
  });
  appendJsonLine(join(tmpDir, "shift.jsonl"), {
    ts: "2026-12-17T03:02:00.000Z",
    event: "soak_result",
    cycleId: "cycle-01",
    baseline: true,
    ref: "origin/main",
    commitSha: "abcdef123456",
    soakResult: { ok: false, passed: 2, total: 3, results: [{ runIndex: 2, ok: false, outputTail: "test/retry-queue.test.ts failed" }] },
  });
  appendJsonLine(join(tmpDir, "shift.jsonl"), {
    ts: "2026-12-17T03:02:10.000Z",
    event: "issue_suppressed_duplicate_file",
    cycleId: "cycle-01",
    issueKey: "DUP-1",
    filePath: "src/utils/currency-format.ts",
    reason: "Covered by open PR #6",
  });
  appendJsonLine(join(tmpDir, "shift.jsonl"), {
    ts: "2026-12-17T03:02:15.000Z",
    event: "cycle_completed",
    epochId: "cycle-01",
    activeMs: 75000,
    plannedSleepMs: 1800000,
  });

  evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-20",
    branchName: "quarantined/no-branch",
    soakResult: { ok: false, passed: 0, total: 3, results: [] },
    sonarGateResult: { ok: false, gateStatus: "BLOCKED" },
    policyCheck: { ok: false, reason: "Protected path" },
    filePath: "src/auth/jwt-middleware.ts",
  });

  const report = generateMorningReport({ runDir: tmpDir });
  assert.equal(report.stats.mainQualityGate, "UNKNOWN");
  assert.equal(report.stats.baselineCyclesFailed, 1);
  assert.equal(report.stats.suppressedCount, 1);
  assert.ok(report.mdContent.includes("**UNKNOWN**"));
  assert.ok(!report.mdContent.includes("Main Quality Gate:** ✅ **PASSED**"));
  assert.ok(report.mdContent.includes("First Thing to Handle This Morning"));
  assert.ok(report.mdContent.includes("2/3"));
  assert.ok(report.mdContent.includes("DUP-1"));
  assert.ok(report.htmlContent.includes(">UNKNOWN<"));
  assert.ok(report.slackPayload.text.includes("Main Gate: UNKNOWN"));
  assert.equal(escapeHtml("<script>"), "&lt;script&gt;");
  assert.equal(escapeHtml(null), "");

  // CLI argument parser accepts both --shift-id and positional
  assert.deepEqual(parseReportCliArgs(["--shift-id", "2026-12-18-nightshift-03"]), {
    shiftId: "2026-12-18-nightshift-03",
    runDir: null,
  });
  assert.deepEqual(parseReportCliArgs(["2026-12-18-nightshift-03"]), {
    shiftId: "2026-12-18-nightshift-03",
    runDir: null,
  });
  assert.deepEqual(parseReportCliArgs(["--run-dir", "/tmp/x"]), {
    shiftId: null,
    runDir: "/tmp/x",
  });
});

test("shift-workflow checkpoint persistence, actual Phase 2 resume, and effect idempotency", async (t) => {
  const tmpDir = join(tmpdir(), "test-wf-resume-run-" + Date.now());
  const tmpRepo = join(tmpdir(), "test-wf-resume-repo-" + Date.now());
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  });
  mkdirSync(tmpDir, { recursive: true });
  initFixtureGitRepo(tmpRepo, { bugFixed: false });

  const issue = {
    key: "BUG-30",
    filePath: "src/calc.mjs",
    line: 2,
    rule: "javascript:S1",
    message: "Fix arithmetic bug",
    type: "BUG",
  };

  // Phase 1: capture the live pre-mechanic running checkpoint (simulating abrupt SIGKILL)
  let savedRunningCheckpoint = null;
  await assert.rejects(
    () =>
      runOrResumeIssueWorkflow({
        runDir: tmpDir,
        repoDir: tmpRepo,
        issue,
        mode: "judge-sandbox",
        hooks: {
          async onBeforeMechanic() {
            const cpFile = join(tmpDir, "checkpoints", "BUG-30.checkpoint.json");
            savedRunningCheckpoint = readFileSync(cpFile, "utf8");
            throw new Error("SIMULATED_CRASH_BEFORE_MECHANIC");
          },
        },
      }),
    /SIMULATED_CRASH_BEFORE_MECHANIC/
  );

  // Restore the exact pre-crash running checkpoint (as left on disk after SIGKILL)
  assert.ok(savedRunningCheckpoint);
  writeFileSync(join(tmpDir, "checkpoints", "BUG-30.checkpoint.json"), savedRunningCheckpoint, "utf8");

  assert.ok(loadIncompleteCheckpoint(tmpDir, "BUG-30") !== null);
  assert.equal(hasEffect(join(tmpDir, "effects.jsonl"), "BUG-30", "fetch_issue_context"), true);
  assert.equal(hasEffect(join(tmpDir, "effects.jsonl"), "BUG-30", "prepare_worktree"), true);
  assert.equal(hasEffect(join(tmpDir, "effects.jsonl"), "BUG-30", "invoke_tirion_mechanic"), false);

  // Phase 2: actually resume and verify completion
  const run2 = await runOrResumeIssueWorkflow({
    runDir: tmpDir,
    repoDir: tmpRepo,
    issue,
    mode: "judge-sandbox",
  });

  assert.equal(run2.resumed, true);
  assert.equal(run2.verification?.promoted, true);
  assert.equal(loadIncompleteCheckpoint(tmpDir, "BUG-30"), null);

  const effects = readFileSync(join(tmpDir, "effects.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.equal(effects.filter((e) => e.effect === "fetch_issue_context").length, 1);
  assert.equal(effects.filter((e) => e.effect === "prepare_worktree").length, 1);
  assert.equal(effects.filter((e) => e.effect === "invoke_tirion_mechanic").length, 1);
});

test("prepare_worktree fails closed when git worktree cannot be created (never falls back to main repo)", async (t) => {
  const tmpDir = join(tmpdir(), "test-wt-failclosed-run-" + Date.now());
  const notAGitRepo = join(tmpdir(), "test-wt-notgit-" + Date.now());
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(notAGitRepo, { recursive: true, force: true });
  });
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(notAGitRepo, { recursive: true });

  await assert.rejects(
    () =>
      runOrResumeIssueWorkflow({
        runDir: tmpDir,
        repoDir: notAGitRepo,
        issue: { key: "WT-FAIL-1", filePath: "src/calc.mjs", line: 1, rule: "S1", type: "BUG", message: "fix" },
        mode: "judge-sandbox",
      }),
    /WORKTREE_ISOLATION_FAILED/
  );
});

test("sanitizeLogOutput redacts *.ts.net URLs and tokens while preserving public URLs", () => {
  const raw =
    'warning: verify base_url=https://gateway.example-mesh.ts.net/v1 and token=demo_bearer_998877 at https://github.com/boowenchen/nightgate';
  const cleaned = sanitizeLogOutput(raw, ["demo_bearer_998877"]);
  assert.ok(!cleaned.includes("example-mesh"));
  assert.ok(!cleaned.includes("demo_bearer_998877"));
  assert.ok(cleaned.includes("https://<redacted-gateway>"));
  assert.ok(cleaned.includes("<redacted-secret>"));
  assert.ok(cleaned.includes("https://github.com/boowenchen/nightgate"));
  assert.equal(sanitizeLogOutput(""), "");
});

test("buildPatchContractPrompt wires Omega Planner plan and omits hardcoded retry cheat hint", (t) => {
  const tmpDir = join(tmpdir(), "test-tirion-metrics-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const profile = createTirionWorkerProfile({ worktreeDir: "/tmp/wt", resultFile: "/tmp/res.json" });
  assert.equal(profile.id, "tirion-mechanic");

  const prompt = buildPatchContractPrompt(
    {
      key: "RETRY-1",
      filePath: "src/utils/retry-queue.ts",
      line: 11,
      rule: "typescript:S9383",
      message: "Await promise",
    },
    undefined,
    { plannerPlan: "1. Await job.run() inside drainRetryQueue.\n2. Run npm test." }
  );
  assert.ok(prompt.includes("STRICT PATCH CONTRACT"));
  assert.ok(prompt.includes("REPAIR PLAN FROM OMEGA PLANNER:"));
  assert.ok(prompt.includes("Await job.run() inside drainRetryQueue."));
  assert.ok(!prompt.includes("NIGHTGATE_SOAK_RUN=2"));

  const resultPath = join(tmpDir, "RETRY-1.result.json");
  writeFileSync(
    resultPath,
    JSON.stringify({
      session_id: "sess-real-1",
      effective_model: "gemini-3.6-flash",
      model_steps: 12,
      tools: { calls: 15 },
      outcome: { status: "completed" },
      usage: {
        turn: {
          input_tokens: 120000,
          output_tokens: 1500,
          cached_input_tokens: 90000,
          reasoning_output_tokens: 50,
        },
      },
    })
  );

  const jsonl = [
    JSON.stringify({ type: "started" }),
    JSON.stringify({ type: "started" }),
    JSON.stringify({ type: "tool_call_started", data: { call_id: "t1", name: "read_file" } }),
    JSON.stringify({ type: "vortex_finding", data: { id: "vf1" } }),
    JSON.stringify({ type: "vortex_warning", data: { id: "vw1" } }),
    JSON.stringify({
      type: "completed",
      data: {
        effective_model: "gemini-3.6-flash",
        cost: { input_tokens: 120000, output_tokens: 1500, cached_input_tokens: 90000 },
      },
    }),
    "invalid json line",
  ].join("\n");

  const ev = parseTirionEvidence(jsonl, resultPath);
  assert.equal(ev.sessionId, "sess-real-1");
  assert.equal(ev.model, "gemini-3.6-flash");
  assert.equal(ev.modelSteps, 12);
  assert.equal(ev.toolCallCount, 15);
  assert.equal(ev.totalTokens, 121500);
  assert.equal(ev.vortexFindings.length, 1);
  assert.equal(ev.vortexWarnings.length, 1);

  const evNoResult = parseTirionEvidence(jsonl, null);
  assert.equal(evNoResult.inputTokens, 120000);
  assert.equal(evNoResult.modelSteps, 2);
});

test("validatePatchScope requires target file and matching test stem, rejecting unrelated test files", () => {
  assert.equal(extractFileStem("src/utils/retry-queue.ts"), "retry-queue");
  assert.equal(isTestFilePath("test/retry-queue.test.ts"), true);
  assert.equal(isTestFilePath("src/billing/tax-rates.ts"), false);
  assert.equal(isMatchingTestFile("test/retry-queue.test.ts", "src/utils/retry-queue.ts"), true);
  assert.equal(isMatchingTestFile("test/invoice.test.ts", "src/utils/retry-queue.ts"), false);

  const empty = validatePatchScope({ touchedFiles: [], targetFilePath: "src/billing/tax-rates.ts" });
  assert.equal(empty.ok, false);

  const okMatching = validatePatchScope({
    touchedFiles: ["./src/billing/tax-rates.ts", "test/tax-rates.test.ts"],
    targetFilePath: "src/billing/tax-rates.ts",
  });
  assert.equal(okMatching.ok, true);

  // Reject modifying only an unrelated test file (audit finding)
  const onlyUnrelatedTest = validatePatchScope({
    touchedFiles: ["test/invoice.test.ts"],
    targetFilePath: "src/utils/retry-queue.ts",
  });
  assert.equal(onlyUnrelatedTest.ok, false);
  assert.ok(onlyUnrelatedTest.reason.includes("missing_target_file"));
  assert.ok(onlyUnrelatedTest.reason.includes("scope_creep"));

  // Reject target + unrelated test file
  const unrelatedTest = validatePatchScope({
    touchedFiles: ["src/utils/retry-queue.ts", "test/invoice.test.ts"],
    targetFilePath: "src/utils/retry-queue.ts",
  });
  assert.equal(unrelatedTest.ok, false);
  assert.ok(unrelatedTest.reason.includes("scope_creep"));

  const protectedFail = validatePatchScope({
    touchedFiles: ["src/billing/tax-rates.ts", "src/auth/jwt-middleware.ts"],
    targetFilePath: "src/billing/tax-rates.ts",
  });
  assert.equal(protectedFail.ok, false);
  assert.ok(protectedFail.reason.includes("protected_paths"));

  const maxFail = validatePatchScope({
    touchedFiles: ["test/tax-rates.test.ts", "test/tax-rates.spec.ts", "test/tax-rates.unit.test.ts", "src/billing/tax-rates.ts"],
    targetFilePath: "src/billing/tax-rates.ts",
  });
  assert.equal(maxFail.ok, false);
  assert.ok(maxFail.reason.includes("max_files_exceeded"));
});

test("safe-exec utils", () => {
  assert.equal(typeof resolveSafeBinary("node"), "string");
  assert.equal(typeof resolveSafeBinary("tirion", { allowFallback: true }), "string");
  assert.throws(() => resolveSafeBinary("invalid_bin_name_123"), /not in the allowed binary list/);
  assert.equal(safeExecFileSync("node", ["-v"]).toString().startsWith("v"), true);
  assert.throws(() => resolveSafePath("/tmp", "../etc/passwd"), /Path traversal/);
  assert.equal(resolveSafePath("/tmp", "foo"), join("/tmp", "foo"));
  assert.throws(() => validateRunDir("../outside"), /not inside allowed base/);
  assert.throws(() => validateRunDir(null), /Invalid runDir/);
});

test("sonarqube connector unit tests and PR gate wait", async () => {
  const headers = authHeaders("my-token");
  assert.equal(headers.Authorization.startsWith("Basic "), true);

  const origFetch = globalThis.fetch;
  let ceMode = "ok";
  globalThis.fetch = async (url) => {
    if (url.includes("/api/issues/search")) {
      return { ok: true, json: async () => ({ issues: [{ key: "ISSUE-1", component: "proj:src/file.mjs", rule: "S1", severity: "MAJOR", type: "CODE_SMELL", message: "msg" }] }) };
    }
    if (url.includes("/api/hotspots/search")) {
      return { ok: true, json: async () => ({ hotspots: [{ key: "HOT-1", component: "proj:src/file.mjs", message: "hotspot msg" }] }) };
    }
    if (url.includes("/api/qualitygates/project_status")) {
      return { ok: true, json: async () => ({ projectStatus: { status: "OK", conditions: [] } }) };
    }
    if (url.includes("/api/ce/component") && url.includes("pullRequest=7")) {
      return {
        ok: true,
        json: async () => ({
          queue: [],
          current: {
            id: "ce-pr-1",
            pullRequest: "7",
            status: ceMode === "ok" ? "SUCCESS" : "FAILED",
            commitSha: "abc1234",
            submittedAt: new Date().toISOString(),
          },
        }),
      };
    }
    if (url.includes("/api/ce/activity") || url.includes("/api/ce/component")) {
      return {
        ok: true,
        json: async () => ({
          current: null,
          tasks: [{ id: "ce-main-1", branch: "main", status: "SUCCESS", submittedAt: new Date().toISOString() }],
        }),
      };
    }
    return { ok: false, status: 500, statusText: "Err" };
  };

  try {
    assert.equal((await fetchOpenIssues({ projectKey: "pk", token: "tok" })).length, 1);
    assert.equal((await fetchSecurityHotspots({ projectKey: "pk", token: "tok" })).length, 1);
    assert.equal((await fetchQualityGateStatus({ projectKey: "pk", token: "tok" })).status, "OK");
    assert.equal((await waitForBranchQualityGate({ projectKey: "pk", token: "tok", branch: "main", pollIntervalMs: 1, timeoutMs: 1000 })).ok, true);

    const prOk = await waitForPullRequestQualityGate({ projectKey: "pk", token: "tok", pullRequest: 7, pollIntervalMs: 1, timeoutMs: 1000 });
    assert.equal(prOk.ok, true);
    assert.equal(prOk.commitSha, "abc1234");

    ceMode = "failed";
    const prFail = await waitForPullRequestQualityGate({ projectKey: "pk", token: "tok", pullRequest: 7, pollIntervalMs: 1, timeoutMs: 1000 });
    assert.equal(prFail.ok, false);
    assert.equal(prFail.ceStatus, "FAILED");

    assert.equal(typeof checkVortexStatus({ cwd: process.cwd() }), "object");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runNightShift suppresses duplicate-file PRs, records flake observations, and surfaces Sonar query errors", async (t) => {
  const tmpRun = join(tmpdir(), "test-shift-v2-run-" + Date.now());
  const tmpRepo = join(tmpdir(), "test-shift-v2-repo-" + Date.now());
  t.after(() => {
    rmSync(tmpRun, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  });
  mkdirSync(tmpRun, { recursive: true });
  initFixtureGitRepo(tmpRepo, { bugFixed: false }); // intentionally failing baseline test to trigger flake observation

  const cli = parseShiftCliArgs(["--target-hours", "6.5", "--interval-minutes", "30", "--resume", "--once"]);
  assert.equal(cli.targetHours, 6.5);
  assert.equal(cli.intervalMinutes, 30);
  assert.equal(cli.resume, true);
  assert.equal(cli.once, true);

  const seen = [];
  await runNightShift({
    runDir: tmpRun,
    repoDir: tmpRepo,
    cycles: 2,
    intervalMinutes: 0,
    mode: "judge-sandbox",
    candidateIssues: [
      { key: "CUR-1", filePath: "src/utils/currency-format.ts", type: "BUG", rule: "S1763", message: "Unreachable" },
      { key: "CUR-2", filePath: "src/utils/currency-format.ts", type: "CODE_SMELL", rule: "S7773", message: "isNaN" },
    ],
    workflowRunner: async ({ issue }) => {
      seen.push(issue.key);
      const promo = evaluateAndRecordPromotion({
        runDir: tmpRun,
        issueKey: issue.key,
        branchName: `nightgate/${issue.key}`,
        filePath: issue.filePath,
        soakResult: { ok: true, passed: 3, total: 3, results: [] },
        sonarGateResult: { ok: true, gateStatus: "OK" },
        policyCheck: { ok: true, reason: "ok" },
        prNumber: 10,
        prUrl: "https://github.com/boowenchen/nightgate-target-api/pull/10",
      });
      return { verification: promo };
    },
  });

  // Only CUR-1 ran; CUR-2 was suppressed because currency-format.ts already has open PR #10!
  assert.deepEqual(seen, ["CUR-1"]);
  const shiftEvents = readFileSync(join(tmpRun, "shift.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((l) => JSON.parse(l));
  assert.ok(shiftEvents.some((e) => e.event === "issue_suppressed_duplicate_file" && e.issueKey === "CUR-2"));
  assert.ok(shiftEvents.some((e) => e.event === "cycle_idle" && e.reason === "all_issues_handled"));

  // Cycle 2 baseline soak failed on the unfixed fixture repo -> flake observation recorded in memory
  const memSummary = await new NightGateMemoryStore(join(tmpRun, "memory.json")).getSummary();
  assert.ok(memSummary.flakeObservations >= 1);
  assert.equal(memSummary.suppressedCount, 1);

  // Test Sonar API failure recording (never silently ignored)
  const tmpRunErr = join(tmpdir(), "test-shift-sonarerr-" + Date.now());
  t.after(() => rmSync(tmpRunErr, { recursive: true, force: true }));
  const origFetch = globalThis.fetch;
  globalThis.fetch = async () => ({ ok: false, status: 503, statusText: "Service Unavailable" });
  try {
    await runNightShift({
      runDir: tmpRunErr,
      repoDir: tmpRepo,
      projectKey: "mock_proj",
      sonarToken: "tok",
      cycles: 1,
      intervalMinutes: 0,
      mode: "live",
      once: true,
    });
    const errEvents = readFileSync(join(tmpRunErr, "shift.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    assert.ok(errEvents.some((e) => e.event === "sonar_query_failed"));
    assert.ok(errEvents.some((e) => e.event === "cycle_idle" && e.reason === "sonar_query_failed"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runNightShift quarantines protected auth issue via mocked SonarQube API and records main gate", async (t) => {
  const runDir = join(tmpdir(), "test-shift-quarantine-run-" + Date.now());
  const repoDir = join(tmpdir(), "test-shift-quarantine-repo-" + Date.now());
  t.after(() => {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });
  mkdirSync(runDir, { recursive: true });
  initFixtureGitRepo(repoDir, { bugFixed: true });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.includes("/api/qualitygates/project_status")) {
      return { ok: true, json: async () => ({ projectStatus: { status: "OK", conditions: [] } }) };
    }
    if (url.includes("/api/issues/search")) {
      return {
        ok: true,
        json: async () => ({
          issues: [
            {
              key: "AUTH-101",
              component: "mock_proj:src/auth/jwt-middleware.ts",
              rule: "typescript:S4790",
              severity: "CRITICAL",
              type: "VULNERABILITY",
              message: "Weak hashing algorithm",
              line: 15,
            },
          ],
        }),
      };
    }
    if (url.includes("/api/hotspots/search")) {
      return { ok: true, json: async () => ({ hotspots: [] }) };
    }
    return { ok: true, json: async () => ({}) };
  };

  try {
    const schedule = await runNightShift({
      runDir,
      repoDir,
      projectKey: "mock_proj",
      sonarToken: "mock-token",
      cycles: 1,
      intervalMinutes: 0,
      mode: "live",
      once: true,
    });

    assert.equal(existsSync(join(runDir, "escalations", "AUTH-101.md")), true);
    assert.equal(verifyLedgerFile(join(runDir, "promotions.jsonl")).valid, true);
    assert.ok(schedule.completedEpochs.includes("cycle-01"));

    const md = readFileSync(join(runDir, "MORNING_REPORT.md"), "utf8");
    assert.ok(md.includes("**OK**"));
    assert.ok(md.includes("AUTH-101"));
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("shift-workflow blocks protected auth issue and records reject in ledger", async (t) => {
  const tmpDir = join(tmpdir(), "test-wf-protected-run-" + Date.now());
  const tmpRepo = join(tmpdir(), "test-wf-protected-repo-" + Date.now());
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  });
  mkdirSync(tmpDir, { recursive: true });
  initFixtureGitRepo(tmpRepo, { bugFixed: true });

  const result = await runOrResumeIssueWorkflow({
    runDir: tmpDir,
    repoDir: tmpRepo,
    issue: {
      key: "AUTH-102",
      filePath: "src/auth/jwt-middleware.ts",
      line: 10,
      rule: "typescript:S4790",
      message: "Insecure JWT hashing",
      type: "VULNERABILITY",
    },
    mode: "judge-sandbox",
  });

  assert.equal(result.verification?.promoted ?? false, false);
  assert.equal(verifyLedgerFile(join(tmpDir, "promotions.jsonl")).valid, true);
});

test("inspectWorktreeScope, computeWorktreeDiffHash, baseline soak, and GitHub PR lifecycle helpers", async (t) => {
  const tmpRepo = join(tmpdir(), "test-scope-repo-" + Date.now());
  const tmpRun = join(tmpdir(), "test-scope-run-" + Date.now());
  t.after(() => {
    rmSync(tmpRepo, { recursive: true, force: true });
    rmSync(tmpRun, { recursive: true, force: true });
  });
  initFixtureGitRepo(tmpRepo, { bugFixed: true });
  mkdirSync(join(tmpRepo, "src", "billing"), { recursive: true });
  mkdirSync(join(tmpRepo, "src", "auth"), { recursive: true });
  mkdirSync(tmpRun, { recursive: true });

  writeFileSync(join(tmpRepo, "src", "billing", "tax.ts"), "export const t = 1;\n");
  writeFileSync(join(tmpRepo, "src", "auth", "jwt.ts"), "export const a = 1;\n");
  safeExecFileSync("git", ["add", "."], { cwd: tmpRepo });
  safeExecFileSync("git", ["commit", "-m", "add billing and auth"], { cwd: tmpRepo });
  const baseCommit = safeExecFileSync("git", ["rev-parse", "HEAD"], { cwd: tmpRepo, encoding: "utf8" }).trim();

  const baseline = runOriginMainBaselineSoak({ repoDir: tmpRepo, runDir: tmpRun, epochId: "cycle-01", mode: "judge-sandbox" });
  assert.equal(baseline.ok, true);
  assert.equal(baseline.passed, 3);
  assert.equal(baseline.detachedWorktree, true);

  writeFileSync(join(tmpRepo, "src", "billing", "tax.ts"), "export const t = 2;\n");
  safeExecFileSync("git", ["add", "."], { cwd: tmpRepo });
  safeExecFileSync("git", ["commit", "-m", "update tax"], { cwd: tmpRepo });
  assert.equal(inspectWorktreeScope({ worktreeDir: tmpRepo, baseCommit, targetFilePath: "src/billing/tax.ts" }).ok, true);

  const diffHash = computeWorktreeDiffHash({ worktreeDir: tmpRepo, baseCommit });
  assert.equal(typeof diffHash, "string");
  assert.equal(diffHash.length, 64);

  writeFileSync(join(tmpRepo, "src", "auth", "jwt.ts"), "export const a = 2;\n");
  const badScope = inspectWorktreeScope({ worktreeDir: tmpRepo, baseCommit, targetFilePath: "src/billing/tax.ts" });
  assert.equal(badScope.ok, false);

  const calls = [];
  const mockExec = (bin, args) => {
    calls.push([bin, ...args]);
    if (args[0] === "pr" && args[1] === "list") return "[]";
    if (args[0] === "pr" && args[1] === "create") return "https://github.com/boowenchen/nightgate-target-api/pull/42\n";
    return "";
  };

  assert.equal(ensureGitHubLabel({ repoDir: tmpRepo, name: "nightgate-ready", execFn: mockExec }), true);
  assert.equal(
    createOrFindDraftPr({
      repoDir: tmpRepo,
      branchName: "nightgate/RETRY-1",
      issue: { key: "RETRY-1", filePath: "src/utils/retry-queue.ts", line: 11, rule: "S9383", message: "Await" },
      execFn: mockExec,
    }).prNumber,
    42
  );
  assert.equal(
    promotePullRequest({
      repoDir: tmpRepo,
      prNumber: 42,
      issue: { key: "RETRY-1" },
      branchName: "nightgate/RETRY-1",
      ledgerEntry: { seq: 1, hash: "abc123" },
      soakResult: { passed: 3, total: 3 },
      sonarGateResult: { gateStatus: "OK", ceTaskId: "ce-1" },
      verifiedCommitSha: "deadbeef",
      execFn: mockExec,
    }),
    true
  );
  assert.equal(
    blockPullRequest({
      repoDir: tmpRepo,
      prNumber: 42,
      issue: { key: "RETRY-1" },
      branchName: "nightgate/RETRY-1",
      ledgerEntry: { seq: 2, hash: "def456" },
      reason: "Policy violation",
      execFn: mockExec,
    }),
    true
  );
  assert.ok(calls.some((c) => c.includes("ready")));
  assert.ok(calls.some((c) => c.some((a) => String(a).includes("deadbeef"))));
  assert.equal(isPromotedLedgerEntry({ decision: { decision: "promote" } }), true);
  assert.equal(isPromotedLedgerEntry({ decision: { decision: "reject" } }), false);
  assert.equal(typeof collectTirionStats(join(tmpRun, "missing")).totalTokens, "number");
});

test("classifyIssueRisk hotspots/rules, resolveCliShiftDir, terminal checkpoints, and prioritization", (t) => {
  assert.equal(classifyIssueRisk({ type: "SECURITY_HOTSPOT", filePath: "src/a.js" }).action, "BLOCKED_FOR_HUMAN");
  assert.equal(classifyIssueRisk({ filePath: "src/a.js", type: "CODE_SMELL", rule: "typescript:S2068" }).action, "BLOCKED_FOR_HUMAN");

  const tmpRunsRoot = join(tmpdir(), "test-runs-root-" + Date.now());
  t.after(() => rmSync(tmpRunsRoot, { recursive: true, force: true }));
  mkdirSync(join(tmpRunsRoot, "valid-shift-01"), { recursive: true });
  assert.equal(resolveCliShiftDir("valid-shift-01", tmpRunsRoot), join(tmpRunsRoot, "valid-shift-01"));
  assert.throws(() => resolveCliShiftDir("../etc", tmpRunsRoot), /Invalid shift ID/);

  assert.equal(isCheckpointTerminal({ phase: "finished" }), true);
  assert.equal(isCheckpointTerminal({ phase: "running", nextNodeIds: ["step2"], completedNodeIds: ["start"] }), false);

  const tmpRun = join(tmpdir(), "test-term-run-" + Date.now());
  t.after(() => rmSync(tmpRun, { recursive: true, force: true }));
  mkdirSync(join(tmpRun, "checkpoints"), { recursive: true });
  writeFileSync(
    join(tmpRun, "checkpoints", "DONE-1.checkpoint.json"),
    JSON.stringify({ checkpoint: { phase: "finished", nextNodeIds: [], completedNodeIds: ["start", "final"] } })
  );
  assert.equal(loadIncompleteCheckpoint(tmpRun, "DONE-1"), null);
  assert.equal(isIssueCompleted(tmpRun, "DONE-1"), true);

  const ordered = prioritizeCandidateIssues([
    { key: "SMELL-1", filePath: "src/utils/currency.ts", type: "CODE_SMELL" },
    { key: "BUG-1", filePath: "src/billing/tax-rates.ts", type: "BUG" },
    { key: "AUTH-1", filePath: "src/auth/jwt-middleware.ts", type: "VULNERABILITY" },
  ]);
  assert.deepEqual(
    ordered.map((x) => x.key),
    ["AUTH-1", "BUG-1", "SMELL-1"]
  );
});

test("v2.1 morning report guards: incomplete cycle, NOT EXECUTED baseline, INVALID ledger halts merges, simulated PR, UNKNOWN state, latest gate error", () => {
  const dir = mkdtempSync(join(tmpdir(), "ng-report-v21-"));
  try {
    // 1. Tampered ledger + incomplete 2nd cycle + latest gate check error + simulated promotion
    writeFileSync(
      join(dir, "shift.jsonl"),
      [
        JSON.stringify({ ts: "2026-12-17T10:00:00Z", event: "shift_started", cyclesCount: 14 }),
        JSON.stringify({ ts: "2026-12-17T10:00:01Z", event: "cycle_started", cycleId: "c1" }),
        JSON.stringify({ ts: "2026-12-17T10:01:00Z", event: "main_quality_gate_checked", status: "OK", checkedAt: "2026-12-17T10:01:00Z" }),
        JSON.stringify({ ts: "2026-12-17T10:02:00Z", event: "cycle_completed", cycleId: "c1", activeMs: 60000 }),
        JSON.stringify({ ts: "2026-12-17T10:30:00Z", event: "cycle_started", cycleId: "c2" }),
        JSON.stringify({ ts: "2026-12-17T10:30:05Z", event: "sonar_query_failed", stage: "main_quality_gate", error: "503 timeout" }),
      ].join("\n") + "\n"
    );

    const promoRes = evaluateAndRecordPromotion({
      runDir: dir,
      issueKey: "SIM-1",
      branchName: "nightgate/SIM-1",
      soakResult: { ok: true, passed: 3, total: 3 },
      sonarGateResult: { ok: true, gateStatus: "OK", ceTaskId: "judge-sandbox-ce" },
      policyCheck: { ok: true, reason: "ok" },
      prUrl: null,
    });
    assert.equal(promoRes.promoted, true);

    // Valid ledger with simulated PR -> must NOT recommend merging
    generateMorningReport({ runDir: dir });
    const simMd = readFileSync(join(dir, "MORNING_REPORT.md"), "utf8");
    assert.match(simMd, /\*\*Cycles Completed:\*\* 1 \/ 14/);
    assert.match(simMd, /NOT EXECUTED/);
    assert.match(simMd, /LATEST CHECK FAILED: 503 timeout/);
    assert.match(simMd, /SIMULATED/);
    assert.doesNotMatch(simMd, /Review & merge/);

    // Real PR URL without live prState -> UNKNOWN (not OPEN)
    const dir2 = mkdtempSync(join(tmpdir(), "ng-report-v21-unk-"));
    try {
      evaluateAndRecordPromotion({
        runDir: dir2,
        issueKey: "REAL-1",
        branchName: "nightgate/REAL-1",
        soakResult: { ok: true, passed: 3, total: 3 },
        sonarGateResult: { ok: true, gateStatus: "OK", ceTaskId: "ce-real-1" },
        policyCheck: { ok: true, reason: "ok" },
        prNumber: 99,
        prUrl: "https://github.com/example/repo/pull/99",
      });
      generateMorningReport({ runDir: dir2 });
      const unkMd = readFileSync(join(dir2, "MORNING_REPORT.md"), "utf8");
      assert.match(unkMd, /\| \[#99\]\(https:\/\/github\.com\/example\/repo\/pull\/99\) \| UNKNOWN \|/);

      // Tamper promotions.jsonl -> INVALID ledger must HALT merges
      const rawLedger = readFileSync(join(dir2, "promotions.jsonl"), "utf8").replace("REAL-1", "REAL-X");
      writeFileSync(join(dir2, "promotions.jsonl"), rawLedger, "utf8");
      generateMorningReport({ runDir: dir2 });
      const badMd = readFileSync(join(dir2, "MORNING_REPORT.md"), "utf8");
      assert.match(badMd, /HALT MERGES/);
      assert.match(badMd, /INVALID/);
      assert.doesNotMatch(badMd, /Review & merge/);
    } finally {
      rmSync(dir2, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.1 gatekeeper commit SHA verification and fail-closed git scope query", () => {
  const dir = mkdtempSync(join(tmpdir(), "ng-gate-v21-"));
  try {
    // Mismatching local vs Sonar commitSha -> fail closed
    const mismatch = evaluateAndRecordPromotion({
      runDir: dir,
      issueKey: "SHA-MISMATCH",
      branchName: "nightgate/SHA-MISMATCH",
      soakResult: { ok: true, passed: 3, total: 3 },
      sonarGateResult: { ok: true, gateStatus: "OK", commitSha: "bbbbbbbbbbbbbbbb" },
      policyCheck: { ok: true, reason: "ok" },
      verifiedCommitSha: "aaaaaaaaaaaaaaaa",
    });
    assert.equal(mismatch.promoted, false);
    assert.equal(mismatch.decision.metadata.commitBindingVerified, false);

    // Matching local vs Sonar commitSha -> promoted & commitBindingVerified === true
    const matched = evaluateAndRecordPromotion({
      runDir: dir,
      issueKey: "SHA-MATCH",
      branchName: "nightgate/SHA-MATCH",
      soakResult: { ok: true, passed: 3, total: 3 },
      sonarGateResult: { ok: true, gateStatus: "OK", commitSha: "cccccccccccccccc" },
      policyCheck: { ok: true, reason: "ok" },
      verifiedCommitSha: "cccccccccccccccc",
    });
    assert.equal(matched.promoted, true);
    assert.equal(matched.decision.metadata.commitBindingVerified, true);

    // getWorktreeTouchedFiles on non-git dir throws (fail closed)
    assert.throws(() => getWorktreeTouchedFiles({ worktreeDir: dir }));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.1 baseline soak fails closed in live mode when origin/main fetch fails", () => {
  const repo = mkdtempSync(join(tmpdir(), "ng-base-fail-"));
  const run = mkdtempSync(join(tmpdir(), "ng-base-run-"));
  try {
    const res = runOriginMainBaselineSoak({ repoDir: repo, runDir: run, epochId: "e1", mode: "live" });
    assert.equal(res.ok, false);
    assert.equal(res.fetchFailed, true);
    assert.equal(res.passed, 0);
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(run, { recursive: true, force: true });
  }
});
test("v2.2 morning report surfaces runner main_quality_gate_error in MD/HTML/Slack and excludes UNKNOWN/CLOSED PRs from merge recommendations", () => {
  const dir = mkdtempSync(join(tmpdir(), "ng-report-v22-"));
  try {
    writeFileSync(
      join(dir, "shift.jsonl"),
      [
        JSON.stringify({ ts: "2026-12-17T10:00:00Z", event: "shift_started", cyclesCount: 2 }),
        JSON.stringify({ ts: "2026-12-17T10:01:00Z", event: "main_quality_gate_checked", status: "OK", checkedAt: "2026-12-17T10:01:00Z" }),
        JSON.stringify({ ts: "2026-12-17T10:02:00Z", event: "cycle_completed", cycleId: "c1", activeMs: 1000 }),
        JSON.stringify({ ts: "2026-12-17T10:30:00Z", event: "main_quality_gate_error", error: "503 upstream timeout" }),
      ].join("\n") + "\n"
    );

    evaluateAndRecordPromotion({
      runDir: dir,
      issueKey: "PR-UNK",
      branchName: "nightgate/PR-UNK",
      soakResult: { ok: true, passed: 3, total: 3 },
      sonarGateResult: { ok: true, gateStatus: "OK", ceTaskId: "ce-unk" },
      policyCheck: { ok: true, reason: "ok" },
      prNumber: 91,
      prUrl: "https://github.com/example/repo/pull/91",
    });
    evaluateAndRecordPromotion({
      runDir: dir,
      issueKey: "PR-CLOSED",
      branchName: "nightgate/PR-CLOSED",
      soakResult: { ok: true, passed: 3, total: 3 },
      sonarGateResult: { ok: true, gateStatus: "OK", ceTaskId: "ce-closed" },
      policyCheck: { ok: true, reason: "ok" },
      prNumber: 92,
      prUrl: "https://github.com/example/repo/pull/92",
    });

    generateMorningReport({ runDir: dir, shiftMeta: { prStates: { "92": "CLOSED" } } });
    const md = readFileSync(join(dir, "MORNING_REPORT.md"), "utf8");
    const html = readFileSync(join(dir, "morning-report.html"), "utf8");
    const slack = readFileSync(join(dir, "morning-slack-payload.json"), "utf8");

    assert.match(md, /LATEST CHECK FAILED: 503 upstream timeout/);
    assert.match(html, /OK \(STALE\)/);
    assert.match(html, /Latest Main Branch Quality Gate check FAILED/);
    assert.match(slack, /LATEST CHECK FAILED/);
    assert.doesNotMatch(md, /Review & merge/);
    assert.match(md, /Confirm live GitHub status of 1 promoted PR\(s\): #91/);
    assert.doesNotMatch(md, /#92.*before merging/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("v2.2 resolveBaseStartRef fails closed in live mode when origin/main fetch fails", () => {
  const dir = mkdtempSync(join(tmpdir(), "ng-fetch-fail-"));
  try {
    assert.throws(() => resolveBaseStartRef(dir, "live"));
    assert.equal(resolveBaseStartRef(dir, "judge-sandbox"), "HEAD");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
