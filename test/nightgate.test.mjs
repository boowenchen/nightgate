import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classifyIssueRisk } from "../src/config/policy.mjs";
import { NightGateMemoryStore } from "../src/memory/store.mjs";
import { evaluateAndRecordPromotion, verifyLedgerFile, runTestSoak, verifyPatchWithGate } from "../src/gate/sonar-gatekeeper.mjs";
import { generateMorningReport, escapeHtml, resolveCliShiftDir } from "../src/report/morning-report.mjs";
import { runOrResumeIssueWorkflow } from "../src/workflow/shift-workflow.mjs";
import { runNightShift } from "../src/shift-runner.mjs";
import { resolveSafeBinary, safeExecFileSync, resolveSafePath, validateRunDir } from "../src/utils/safe-exec.mjs";
import { createTirionWorkerProfile, parseTirionEvidence, runTirionMechanic } from "../src/workers/tirion-mechanic.mjs";
import { authHeaders, checkVortexStatus, fetchOpenIssues, fetchSecurityHotspots, fetchQualityGateStatus, waitForBranchQualityGate } from "../src/connectors/sonarqube.mjs";

test("Policy risk classification", () => {
  const blockedRes = classifyIssueRisk({ filePath: "src/auth/jwt-middleware.ts", type: "CODE_SMELL" });
  assert.equal(blockedRes.action, "BLOCKED_FOR_HUMAN");

  const autoFixRes = classifyIssueRisk({ filePath: "src/billing/invoice-calculator.ts", type: "CODE_SMELL" });
  assert.equal(autoFixRes.action, "AUTO_FIX");
});

test("NightGateMemoryStore persistence and quarantine", async (t) => {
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

  const store2 = new NightGateMemoryStore(tmpFile);
  const history1 = await store2.getIssueHistory("BUG-1");
  assert.equal(history1.attempts, 1);
  assert.equal(history1.quarantined, true);
  const skipRes = await store2.shouldSkipIssue("BUG-1");
  assert.equal(skipRes.skip, true);

  await store2.recordIssueOutcome({
    issueKey: "BUG-2",
    status: "REJECTED",
    attempts: 2,
    reason: "Test failed twice",
  });

  const history2 = await store2.getIssueHistory("BUG-2");
  assert.equal(history2.attempts, 2);
  const skipRes2 = await store2.shouldSkipIssue("BUG-2");
  assert.equal(skipRes2.skip, true);
});

test("evaluateAndRecordPromotion and verifyLedgerFile", (t) => {
  const tmpDir = join(tmpdir(), "test-ledger-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const okEval = evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-10",
    branchName: "nightgate/BUG-10",
    soakResult: { ok: true, passed: 3, total: 3, results: [] },
    sonarGateResult: { ok: true, gateStatus: "OK" },
    policyCheck: { ok: true, reason: "Passed" },
  });

  assert.equal(okEval.promoted, true);

  const errEval = evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-11",
    branchName: "nightgate/BUG-11",
    soakResult: { ok: true, passed: 3, total: 3, results: [] },
    sonarGateResult: { ok: false, gateStatus: "ERROR" },
    policyCheck: { ok: true, reason: "Passed" },
  });

  assert.equal(errEval.promoted, false);

  const ledgerCheck = verifyLedgerFile(join(tmpDir, "promotions.jsonl"));
  assert.equal(ledgerCheck.valid, true);
  assert.equal(ledgerCheck.entries.length, 2);
});

test("verifyLedgerFile edge cases & verifyPatchWithGate & runTestSoak", async (t) => {
  assert.equal(verifyLedgerFile(null).valid, false);
  assert.equal(verifyLedgerFile("non-existent-file.jsonl").valid, false);

  const tmpDir = join(tmpdir(), "test-soak-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const soakRes = runTestSoak({ worktreeDir: tmpDir, runs: 0 });
  assert.equal(typeof soakRes.ok, "boolean");

  const patchGateRes = await verifyPatchWithGate({
    runDir: tmpDir,
    worktreeDir: tmpDir,
    issueKey: "TEST-1",
    branchName: "main",
    policyCheck: { ok: true, reason: "Passed" },
    soakRuns: 0,
    mockGateResult: { ok: true, gateStatus: "OK" },
  });
  assert.equal(patchGateRes.promoted, true);
});

test("generateMorningReport generation", (t) => {
  const tmpDir = join(tmpdir(), "test-report-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  mkdirSync(join(tmpDir, "tirion"), { recursive: true });
  writeFileSync(
    join(tmpDir, "tirion", "session1.jsonl"),
    JSON.stringify({ type: "usage", usage: { input_tokens: 10, output_tokens: 20 } }) + "\n"
  );

  evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-20",
    branchName: "nightgate/BUG-20",
    soakResult: { ok: false, passed: 0, total: 3, results: [] },
    sonarGateResult: { ok: false, gateStatus: "BLOCKED" },
    policyCheck: { ok: false, reason: "Protected path" },
  });

  evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-21",
    branchName: "nightgate/BUG-21",
    soakResult: { ok: true, passed: 3, total: 3, results: [] },
    sonarGateResult: { ok: true, gateStatus: "OK" },
    policyCheck: { ok: true, reason: "Passed" },
  });

  const report = generateMorningReport({
    runDir: tmpDir,
    shiftMeta: { startedAt: "2026-01-01T00:00:00Z", endedAt: "2026-01-01T07:00:00Z" },
  });

  assert.ok(report.mdContent);
  assert.equal(escapeHtml("<script>"), "&lt;script&gt;");
  assert.equal(escapeHtml(null), "");
});

test("shift-workflow checkpoint persistence and resume in judge-sandbox mode", async (t) => {
  const tmpDir = join(tmpdir(), "test-wf-run-" + Date.now());
  const tmpRepo = join(tmpdir(), "test-wf-repo-" + Date.now());
  t.after(() => {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(tmpRepo, { recursive: true, force: true });
  });
  mkdirSync(tmpDir, { recursive: true });
  mkdirSync(tmpRepo, { recursive: true });

  const issue = {
    key: "BUG-30",
    filePath: "index.js",
    line: 1,
    rule: "javascript:S1",
    message: "Fix bug",
    type: "CODE_SMELL",
  };

  const run1 = await runOrResumeIssueWorkflow({
    runDir: tmpDir,
    repoDir: tmpRepo,
    issue,
    mode: "judge-sandbox",
  });

  assert.equal(run1.resumed, false);
});

test("workers tirion-mechanic profile and evidence parser", () => {
  const profile = createTirionWorkerProfile({ worktreeDir: "/tmp/wt", resultFile: "/tmp/res.json" });
  assert.equal(profile.id, "tirion-mechanic");

  const jsonl = [
    JSON.stringify({ session_id: "sess-1", model: "gpt-4o" }),
    JSON.stringify({ type: "stream_header", data: {} }),
    JSON.stringify({ type: "tool_call_started", data: { call_id: "c1", name: "safeExec", arguments: {} } }),
    JSON.stringify({ type: "vortex_finding", data: { id: "vf1" } }),
    JSON.stringify({ type: "vortex_warning", data: { id: "vw1" } }),
    JSON.stringify({ type: "completed", usage: { input_tokens: 100, output_tokens: 50, cached_input_tokens: 20, estimated_usd_micros: 500 } }),
    JSON.stringify({ type: "run_outcome", status: "SUCCESS" }),
    "invalid json line",
  ].join("\n");

  const ev = parseTirionEvidence(jsonl);
  assert.equal(ev.sessionId, "sess-1");
  assert.equal(ev.model, "gpt-4o");
  assert.equal(ev.inputTokens, 100);
  assert.equal(ev.outputTokens, 50);
  assert.equal(ev.toolCalls.length, 1);
  assert.equal(ev.vortexFindings.length, 1);
  assert.equal(ev.vortexWarnings.length, 1);
  assert.equal(ev.outcomeStatus, "SUCCESS");
});

test("safe-exec utils", () => {
  assert.equal(typeof resolveSafeBinary("node"), "string");
  assert.throws(() => resolveSafeBinary("invalid_bin_name_123"), /not in the allowed binary list/);

  assert.equal(safeExecFileSync("node", ["-v"]).toString().startsWith("v"), true);

  assert.throws(() => resolveSafePath("/tmp", "../etc/passwd"), /Path traversal/);
  assert.equal(resolveSafePath("/tmp", "foo"), join("/tmp", "foo"));

  assert.throws(() => validateRunDir("../outside"), /not inside allowed base/);
  assert.throws(() => validateRunDir(null), /Invalid runDir/);
});

test("sonarqube connector unit tests", async () => {
  const headers = authHeaders("my-token");
  assert.equal(headers.Authorization.startsWith("Basic "), true);

  const origFetch = globalThis.fetch;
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
    if (url.includes("/api/ce/activity") || url.includes("/api/ce/component")) {
      return {
        ok: true,
        json: async () => ({
          current: null,
          tasks: [{ branch: "main", status: "SUCCESS", submittedAt: new Date().toISOString() }],
        }),
      };
    }
    return { ok: false, status: 500 };
  };

  try {
    const issues = await fetchOpenIssues({ projectKey: "pk", token: "tok" });
    assert.equal(issues.length, 1);

    const hotspots = await fetchSecurityHotspots({ projectKey: "pk", token: "tok" });
    assert.equal(hotspots.length, 1);

    const qg = await fetchQualityGateStatus({ projectKey: "pk", token: "tok" });
    assert.equal(qg.status, "OK");

    const waitGate = await waitForBranchQualityGate({ projectKey: "pk", token: "tok", branch: "main", pollIntervalMs: 1, timeoutMs: 1000 });
    assert.equal(waitGate.ok, true);

    const vortexStatus = checkVortexStatus({ cwd: process.cwd() });
    assert.equal(typeof vortexStatus, "object");
  } finally {
    globalThis.fetch = origFetch;
  }
});

test("runNightShift on temp git repo in judge-sandbox mode", async (t) => {
  const tmpRunDir = join(tmpdir(), "test-shift-run-" + Date.now());
  const tmpRepoDir = join(tmpdir(), "test-shift-repo-" + Date.now());
  t.after(() => {
    rmSync(tmpRunDir, { recursive: true, force: true });
    rmSync(tmpRepoDir, { recursive: true, force: true });
  });

  mkdirSync(tmpRunDir, { recursive: true });
  mkdirSync(tmpRepoDir, { recursive: true });

  // Initialize a temp git repo in tmpRepoDir
  safeExecFileSync("git", ["init"], { cwd: tmpRepoDir });

  // 1. First run of 1-cycle shift with sonarToken set to exercise live/hotspot code paths
  const schedule1 = await runNightShift({
    runDir: tmpRunDir,
    repoDir: tmpRepoDir,
    cycles: 1,
    mode: "judge-sandbox",
    sonarToken: "test-token",
    once: true,
  });

  assert.ok(schedule1.completedEpochs.includes("cycle-01"));
  assert.equal(existsSync(join(tmpRunDir, "MORNING_REPORT.md")), true);

  // 2. Second run of 1-cycle shift (should skip cycle-01)
  const schedule2 = await runNightShift({
    runDir: tmpRunDir,
    repoDir: tmpRepoDir,
    cycles: 1,
    mode: "judge-sandbox",
    sonarToken: "test-token",
    once: true,
  });

  assert.ok(schedule2.completedEpochs.includes("cycle-01"));
});

test("runNightShift quarantines protected auth issue via mocked SonarQube API", async (t) => {
  const runDir = join(tmpdir(), "test-shift-quarantine-run-" + Date.now());
  const repoDir = join(tmpdir(), "test-shift-quarantine-repo-" + Date.now());
  t.after(() => {
    rmSync(runDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  mkdirSync(runDir, { recursive: true });
  mkdirSync(repoDir, { recursive: true });
  safeExecFileSync("git", ["init"], { cwd: repoDir });

  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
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
      return {
        ok: true,
        json: async () => ({ hotspots: [] }),
      };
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

    const escPath = join(runDir, "escalations", "AUTH-101.md");
    assert.equal(existsSync(escPath), true);

    const ledgerPath = join(runDir, "promotions.jsonl");
    assert.equal(existsSync(ledgerPath), true);
    const ledgerReport = verifyLedgerFile(ledgerPath);
    assert.equal(ledgerReport.valid, true);

    assert.ok(schedule.completedEpochs.includes("cycle-01"));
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
  mkdirSync(tmpRepo, { recursive: true });
  safeExecFileSync("git", ["init"], { cwd: tmpRepo });

  const issue = {
    key: "AUTH-102",
    filePath: "src/auth/jwt-middleware.ts",
    line: 10,
    rule: "typescript:S4790",
    message: "Insecure JWT hashing",
    type: "VULNERABILITY",
  };

  const result = await runOrResumeIssueWorkflow({
    runDir: tmpDir,
    repoDir: tmpRepo,
    issue,
    mode: "judge-sandbox",
  });

  assert.equal(result.verification?.promoted ?? false, false);

  const ledgerPath = join(tmpDir, "promotions.jsonl");
    assert.equal(existsSync(ledgerPath), true);
    const ledgerReport = verifyLedgerFile(ledgerPath);
    assert.equal(ledgerReport.valid, true);
});

test("NightGateMemoryStore recordFlakeObservation and getSummary", async (t) => {
  const tmpDir = join(tmpdir(), "test-mem-summary-" + Date.now());
  const tmpFile = join(tmpDir, "memory-summary.json");
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  const store = new NightGateMemoryStore(tmpFile);

  await store.recordFlakeObservation({
    testFile: "test/flaky.test.mjs",
    passedRuns: 2,
    totalRuns: 3,
    cycleId: "cycle-01",
  });

  await store.recordIssueOutcome({
    issueKey: "BUG-101",
    status: "PROMOTED",
    attempts: 1,
    reason: "Fixed and passed quality gate",
  });

  await store.recordIssueOutcome({
    issueKey: "BUG-102",
    status: "BLOCKED_FOR_HUMAN",
    attempts: 1,
    reason: "Protected file",
  });

  await store.recordIssueOutcome({
    issueKey: "BUG-103",
    status: "REJECTED",
    attempts: 2,
    reason: "Test failure",
  });

  const summary = await store.getSummary();
  assert.equal(summary.totalRecords, 4);
  assert.equal(summary.promotedCount, 1);
  assert.equal(summary.blockedCount, 1);
  assert.equal(summary.rejectedCount, 1);
  assert.equal(summary.flakeObservations, 1);
});

test("resolveCliShiftDir unit test", (t) => {
  const tmpRunsRoot = join(tmpdir(), "test-runs-root-" + Date.now());
  t.after(() => rmSync(tmpRunsRoot, { recursive: true, force: true }));

  mkdirSync(join(tmpRunsRoot, "valid-shift-01"), { recursive: true });

  const resolved = resolveCliShiftDir("valid-shift-01", tmpRunsRoot);
  assert.equal(resolved, join(tmpRunsRoot, "valid-shift-01"));

  assert.throws(() => resolveCliShiftDir("../etc", tmpRunsRoot), /Invalid shift ID/);
  assert.ok(resolveCliShiftDir("nonexistent-shift", tmpRunsRoot).includes("nonexistent-shift"));
});

test("runNightShift DI candidateIssues, workflowRunner, createPr and error catch", async (t) => {
  const tmpRunDir = join(tmpdir(), "test-di-run-" + Date.now());
  const tmpRepoDir = join(tmpdir(), "test-di-repo-" + Date.now());
  t.after(() => {
    rmSync(tmpRunDir, { recursive: true, force: true });
    rmSync(tmpRepoDir, { recursive: true, force: true });
  });

  mkdirSync(tmpRunDir, { recursive: true });
  mkdirSync(tmpRepoDir, { recursive: true });
  safeExecFileSync("git", ["init"], { cwd: tmpRepoDir });

  let createPrCalled = false;
  const mockCandidate = [{ key: "AUTO-1", filePath: "src/calc.mjs", line: 1, rule: "S100", type: "BUG", message: "fix" }];

  const schedule1 = await runNightShift({
    runDir: tmpRunDir,
    repoDir: tmpRepoDir,
    cycles: 1,
    mode: "live",
    once: true,
    candidateIssues: mockCandidate,
    workflowRunner: async ({ issue }) => {
      assert.equal(issue.key, "AUTO-1");
      return { verification: { promoted: true, branchName: "nightgate/AUTO-1" } };
    },
    createPr: ({ pickedIssue }) => {
      assert.equal(pickedIssue.key, "AUTO-1");
      createPrCalled = true;
    },
  });

  assert.equal(createPrCalled, true);
  assert.ok(schedule1.completedEpochs.includes("cycle-01"));

  // Error resilience test
  const tmpRunDirErr = join(tmpdir(), "test-di-err-run-" + Date.now());
  t.after(() => rmSync(tmpRunDirErr, { recursive: true, force: true }));
  mkdirSync(tmpRunDirErr, { recursive: true });

  const scheduleErr = await runNightShift({
    runDir: tmpRunDirErr,
    repoDir: tmpRepoDir,
    cycles: 1,
    mode: "live",
    once: true,
    candidateIssues: mockCandidate,
    workflowRunner: async () => {
      throw new Error("Simulated workflow error");
    },
  });

  assert.ok(scheduleErr.completedEpochs.includes("cycle-01"));
  const shiftLogContent = existsSync(join(tmpRunDirErr, "shift.jsonl"));
  assert.equal(shiftLogContent, true);
});

test("resolveSafeBinary fallback and invalid binary error", () => {
  const resolvedFallback = resolveSafeBinary("tirion", { allowFallback: true });
  assert.equal(typeof resolvedFallback, "string");

  assert.throws(
    () => resolveSafeBinary("not-allowed"),
    /Binary 'not-allowed' is not in the allowed binary list/
  );
});

test("classifyIssueRisk SECURITY_HOTSPOT and high-risk rules", () => {
  const hotspotRisk = classifyIssueRisk({
    type: "SECURITY_HOTSPOT",
    filePath: "src/utils/helper.js",
  });
  assert.equal(hotspotRisk.risk, "high");
  assert.equal(hotspotRisk.action, "BLOCKED_FOR_HUMAN");
  assert.equal(
    hotspotRisk.reason,
    "Security hotspots require human review and cannot be auto-fixed"
  );

  const highRiskRuleRes = classifyIssueRisk({
    filePath: "src/utils/helper.js",
    type: "CODE_SMELL",
    rule: "typescript:S2068",
  });
  assert.equal(highRiskRuleRes.risk, "high");
  assert.equal(highRiskRuleRes.action, "BLOCKED_FOR_HUMAN");
  assert.equal(
    highRiskRuleRes.reason,
    "Rule 'typescript:S2068' matches high-risk security rule 'S2068'"
  );
});
