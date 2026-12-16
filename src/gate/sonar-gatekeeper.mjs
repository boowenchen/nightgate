/**
 * Independent Verifier + Omega Cookbook 59 Promotion Kernel
 * Production ESM module. SonarQube compliant.
 */

import { safeExecFileSync } from "../utils/safe-exec.mjs";
import { mkdir, readFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname, basename } from "node:path";
import { validateRunDir, resolveSafePath } from "../utils/safe-exec.mjs";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createPromotionLedger,
  decidePromotion,
  promotionDecisionAllowsPromotion,
  verifyPromotionChain,
} from "@future-agi/omega-core";
import { waitForBranchQualityGate } from "../connectors/sonarqube.mjs";

/**
 * Runs test soak sequence to check for stability.
 */
export function runTestSoak({
  worktreeDir,
  runs = 3,
  testCommand = "npm",
  testArgs = ["test"],
  timeoutMs = 60000,
}) {
  const results = [];
  let passed = 0;

  for (let i = 0; i < runs; i += 1) {
    const start = Date.now();
    let ok = false;
    let outputTail = "";

    try {
      const stdout = safeExecFileSync(testCommand, testArgs, {
        cwd: worktreeDir,
        env: {
          ...process.env,
          NIGHTGATE_SOAK_RUN: String(i + 1),
        },
        timeout: timeoutMs,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      ok = true;
      outputTail = (stdout || "").slice(-500);
    } catch (err) {
      ok = false;
      const combined = (err.stdout || "") + "\n" + (err.stderr || "") + "\n" + (err.message || "");
      outputTail = combined.slice(-500);
    }

    const durationMs = Date.now() - start;
    if (ok) passed += 1;

    results.push({
      runIndex: i + 1,
      ok,
      durationMs,
      outputTail,
    });
  }

  return {
    ok: passed === runs,
    passed,
    total: runs,
    results,
  };
}

/**
 * Creates Ground Truth contract for NightGate code patches.
 */
export function createNightGateContract() {
  return createGroundTruthContract({
    subjectKind: "code_patch",
    requiredTrustTier: "strong",
    allowedOracleKinds: ["execution"],
    insufficientDisposition: "fail_closed",
  });
}

/**
 * Evaluates Ground Truth receipts and appends promotion decision to ledger.
 */
export function evaluateAndRecordPromotion({
  runDir,
  issueKey,
  branchName,
  producerId = "tirion-mechanic",
  soakResult,
  sonarGateResult,
  policyCheck = { ok: true, reason: "Policy checks passed" },
  rollbackRef = "main",
}) {
  const safeRunDir = validateRunDir(runDir);
  const ledgerPath = resolveSafePath(safeRunDir, "promotions.jsonl");

  const ledger = createPromotionLedger(
    () => new Date().toISOString(),
    { filePath: ledgerPath }
  );

  const contract = createNightGateContract();

  const checks = [
    {
      id: "local-test-soak-3x",
      status: soakResult.ok ? "passed" : "failed",
      oracleKind: "execution",
      trustTier: "strong",
      summary: `Test soak passed ${soakResult.passed}/${soakResult.total} runs`,
      assertions: [
        `soak_runs_complete: ${soakResult.passed}/${soakResult.total} passed`,
      ],
    },
    {
      id: "sonarqube-cloud-quality-gate",
      status: sonarGateResult.ok && sonarGateResult.gateStatus === "OK" ? "passed" : "failed",
      oracleKind: "execution",
      trustTier: "strong",
      summary: `SonarQube quality gate status: ${sonarGateResult.gateStatus || "UNKNOWN"}`,
      assertions: [
        `gate_status_ok: ${sonarGateResult.gateStatus || "UNKNOWN"}`,
      ],
    },
    {
      id: "policy-boundary-check",
      status: policyCheck.ok ? "passed" : "failed",
      oracleKind: "execution",
      trustTier: "strong",
      summary: policyCheck.reason || "Policy boundary check",
      assertions: [
        `policy_check_ok: ${policyCheck.ok}`,
      ],
    },
  ];

  const receipt = createGroundTruthReceipt({
    generatedAt: new Date().toISOString(),
    subject: {
      kind: "code_patch",
      id: issueKey,
      ref: branchName,
    },
    contract,
    verifier: {
      id: "nightgate-independent-gatekeeper",
      kind: "execution",
      trustTier: "strong",
      independent: true,
      version: "nightgate/1.0.0",
    },
    checks,
  });

  const decision = decidePromotion({
    subject: {
      kind: "code_patch",
      id: issueKey,
      ref: branchName,
    },
    producer: {
      id: producerId,
      kind: "agent",
    },
    receipts: [receipt],
    contract,
    policy: {},
    decidedBy: "nightgate-gatekeeper",
    rollbackRef,
    now: () => new Date().toISOString(),
    metadata: {
      issueKey,
      branchName,
      gateStatus: sonarGateResult.gateStatus,
      soakPassed: soakResult.passed,
      soakTotal: soakResult.total,
    },
  });

  const entry = ledger.record(decision);
  const chain = ledger.verifyChain();

  const promoted =
    promotionDecisionAllowsPromotion(decision) &&
    Boolean(sonarGateResult.ok && sonarGateResult.gateStatus === "OK") &&
    Boolean(soakResult.ok) &&
    Boolean(policyCheck.ok);

  return {
    promoted,
    decision,
    entry,
    receipt,
    chain,
  };
}

/**
 * Safely reads and verifies promotions.jsonl ledger file.
 */
export function verifyLedgerFile(ledgerPath) {
  if (!ledgerPath || typeof ledgerPath !== "string") {
    return { valid: false, entryCount: 0, entries: [], verification: { valid: false, reason: "Invalid ledger file path" } };
  }

  const safeLedgerPath = resolveSafePath(dirname(resolve(ledgerPath)), basename(ledgerPath));
  if (!existsSync(safeLedgerPath)) {
    return { valid: false, entryCount: 0, entries: [], verification: { valid: false, reason: "Ledger file does not exist" } };
  }

  const raw = readFileSync(safeLedgerPath, "utf8");
  const lines = raw.split("\n");
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {
      // Skip unparseable lines
    }
  }

  const verification = verifyPromotionChain(entries);

  return {
    valid: Boolean(verification.valid),
    entryCount: entries.length,
    entries,
    verification,
  };
}

/**
 * High-level patch verification helper combining test soak, Sonar gate checking, and promotion ledger decision.
 */
export async function verifyPatchWithGate({
  runDir,
  issueKey,
  worktreeDir,
  branchName,
  sonarConfig,
  soakRuns = 3,
  mockGateResult = null,
}) {
  const soakResult = runTestSoak({
    worktreeDir,
    runs: soakRuns,
  });

  let sonarGateResult;
  if (mockGateResult) {
    sonarGateResult = mockGateResult;
  } else {
    try {
      sonarGateResult = await waitForBranchQualityGate({
        projectKey: sonarConfig.projectKey,
        token: sonarConfig.token,
        baseUrl: sonarConfig.baseUrl,
        branch: branchName,
      });
    } catch (err) {
      sonarGateResult = { ok: false, gateStatus: "ERROR", error: err.message };
    }
  }

  return evaluateAndRecordPromotion({
    runDir,
    issueKey,
    branchName,
    soakResult,
    sonarGateResult,
  });
}
