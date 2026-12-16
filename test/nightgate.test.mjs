import { tmpdir } from "node:os";
import { test } from "node:test";
import assert from "node:assert/strict";
import { rmSync, mkdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { classifyIssueRisk } from "../src/config/policy.mjs";
import { NightGateMemoryStore } from "../src/memory/store.mjs";
import { evaluateAndRecordPromotion, verifyLedgerFile } from "../src/gate/sonar-gatekeeper.mjs";
import { generateMorningReport } from "../src/report/morning-report.mjs";
import { runOrResumeIssueWorkflow } from "../src/workflow/shift-workflow.mjs";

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

test("generateMorningReport generation", (t) => {
  const tmpDir = join(tmpdir(), "test-report-" + Date.now());
  t.after(() => rmSync(tmpDir, { recursive: true, force: true }));
  mkdirSync(tmpDir, { recursive: true });

  evaluateAndRecordPromotion({
    runDir: tmpDir,
    issueKey: "BUG-20",
    branchName: "nightgate/BUG-20",
    soakResult: { ok: false, passed: 0, total: 3, results: [] },
    sonarGateResult: { ok: false, gateStatus: "BLOCKED" },
    policyCheck: { ok: false, reason: "Protected path" },
  });

  const report = generateMorningReport({ runDir: tmpDir });

  assert.ok(report.mdContent || report.mdPath);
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
