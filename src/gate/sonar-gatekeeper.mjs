/**
 * Independent Verifier + Omega Cookbook 59 Promotion Kernel
 * Production ESM module. SonarQube compliant.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve, dirname, basename } from "node:path";
import { safeExecFileSync, validateRunDir, resolveSafePath } from "../utils/safe-exec.mjs";
import { DEFAULT_POLICY, normalizeRepoPath, validatePatchScope } from "../config/policy.mjs";
import {
  createGroundTruthContract,
  createGroundTruthReceipt,
  createPromotionLedger,
  decidePromotion,
  promotionDecisionAllowsPromotion,
  verifyPromotionChain,
} from "@future-agi/omega-core";
import {
  waitForBranchQualityGate,
  waitForPullRequestQualityGate,
} from "../connectors/sonarqube.mjs";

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
 * Lists modified and untracked files in a git worktree relative to baseCommit (or HEAD).
 * @param {{ worktreeDir: string, baseCommit?: string | null }} params
 * @returns {string[]}
 */
export function getWorktreeTouchedFiles({ worktreeDir, baseCommit = null }) {
  const files = new Set();

  if (baseCommit) {
    try {
      const committed = safeExecFileSync("git", ["diff", "--name-only", `${baseCommit}..HEAD`], {
        cwd: worktreeDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      });
      for (const line of committed.split("\n")) {
        const norm = normalizeRepoPath(line.trim());
        if (norm) files.add(norm);
      }
    } catch {
      // Ignore if baseCommit cannot be diffed
    }
  }

  try {
    const unstaged = safeExecFileSync("git", ["diff", "--name-only", "HEAD"], {
      cwd: worktreeDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of unstaged.split("\n")) {
      const norm = normalizeRepoPath(line.trim());
      if (norm) files.add(norm);
    }
  } catch {
    // Ignore if worktree is not a git repo or has no HEAD
  }

  try {
    const porcelain = safeExecFileSync("git", ["status", "--porcelain"], {
      cwd: worktreeDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    for (const line of porcelain.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const filePart = trimmed.slice(2).trim();
      const arrowIdx = filePart.lastIndexOf(" -> ");
      const target = arrowIdx >= 0 ? filePart.slice(arrowIdx + 4) : filePart;
      const norm = normalizeRepoPath(target);
      if (norm) files.add(norm);
    }
  } catch {
    // Ignore if git status unavailable
  }

  return [...files];
}

/**
 * Inspects git diff inside a worktree and validates touched files against NightGate policy.
 * @param {{ worktreeDir: string, baseCommit?: string | null, targetFilePath?: string, policy?: typeof DEFAULT_POLICY }} params
 */
export function inspectWorktreeScope({
  worktreeDir,
  baseCommit = null,
  targetFilePath = "",
  policy = DEFAULT_POLICY,
}) {
  const touchedFiles = getWorktreeTouchedFiles({ worktreeDir, baseCommit });
  return validatePatchScope({ touchedFiles, targetFilePath, policy });
}

/**
 * Ensures a GitHub label exists (creates or updates idempotently).
 */
export function ensureGitHubLabel({ repoDir, name, color = "238636", description = "Managed by NightGate", execFn = safeExecFileSync }) {
  try {
    execFn(
      "gh",
      ["label", "create", name, "--color", color, "--description", description, "--force"],
      { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds an existing PR for a branch or opens a new Draft PR on GitHub.
 * @returns {{ prNumber: number | null, prUrl: string | null, created: boolean }}
 */
export function createOrFindDraftPr({ repoDir, branchName, issue, baseBranch = "main", execFn = safeExecFileSync }) {
  try {
    const listOut = execFn(
      "gh",
      ["pr", "list", "--head", branchName, "--state", "open", "--json", "number,url"],
      { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    const existing = JSON.parse(listOut || "[]");
    if (Array.isArray(existing) && existing.length > 0 && existing[0].number) {
      return {
        prNumber: Number(existing[0].number),
        prUrl: existing[0].url || null,
        created: false,
      };
    }
  } catch {
    // Proceed to create Draft PR
  }

  const filePath = issue?.filePath || "target file";
  const title = `fix(nightgate): repair ${filePath} (${issue?.key || "issue"})`;
  const body = [
    "## Automated NightGate Draft PR",
    "",
    `- **Issue Key:** \`${issue?.key || "unknown"}\``,
    `- **File:** \`${filePath}\` (line ${issue?.line ?? "N/A"})`,
    `- **Rule:** \`${issue?.rule || "unknown"}\``,
    `- **Message:** ${issue?.message || "Repair reported issue"}`,
    "",
    "_Opened as Draft pending SonarCloud Pull Request Quality Gate & Omega Promotion Ledger verification._",
  ].join("\n");

  const createOut = execFn(
    "gh",
    [
      "pr",
      "create",
      "--draft",
      "--base",
      baseBranch,
      "--head",
      branchName,
      "--title",
      title,
      "--body",
      body,
    ],
    { cwd: repoDir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );

  const prUrl = (createOut || "").trim().split("\n").pop()?.trim() || null;
  const match = prUrl ? /\/pull\/(\d+)/.exec(prUrl) : null;
  const prNumber = match ? Number.parseInt(match[1], 10) : null;

  return { prNumber, prUrl, created: true };
}

/**
 * Marks a verified Draft PR ready for review, adds `nightgate-ready`, and posts SHA-256 receipt comment.
 */
export function promotePullRequest({
  repoDir,
  prNumber,
  issue,
  branchName,
  ledgerEntry,
  soakResult,
  sonarGateResult,
  execFn = safeExecFileSync,
}) {
  if (!prNumber) {
    return false;
  }
  ensureGitHubLabel({
    repoDir,
    name: "nightgate-ready",
    color: "238636",
    description: "Verified by NightGate (3x soak + SonarCloud Quality Gate OK)",
    execFn,
  });

  const prStr = String(prNumber);
  try {
    execFn("gh", ["pr", "ready", prStr], {
      cwd: repoDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    // PR may already be ready
  }

  execFn("gh", ["pr", "edit", prStr, "--add-label", "nightgate-ready"], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const receiptBody = [
    "### ✅ NightGate Promotion Receipt (Ready to Merge)",
    "",
    `- **Issue Key:** \`${issue?.key || "unknown"}\``,
    `- **Branch:** \`${branchName}\``,
    `- **Local Test Soak:** ${soakResult?.passed ?? 0}/${soakResult?.total ?? 0} passed`,
    `- **SonarCloud PR Quality Gate:** \`${sonarGateResult?.gateStatus || "OK"}\` (CE Task: \`${sonarGateResult?.ceTaskId || "N/A"}\`)`,
    `- **Ledger Seq:** \`${ledgerEntry?.seq ?? "N/A"}\``,
    `- **Ledger SHA-256 Hash:** \`${ledgerEntry?.hash || "N/A"}\``,
  ].join("\n");

  execFn("gh", ["pr", "comment", prStr, "--body", receiptBody], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  return true;
}

/**
 * Labels a rejected Draft PR `nightgate-blocked` and posts an honest explanation comment.
 */
export function blockPullRequest({
  repoDir,
  prNumber,
  issue,
  branchName,
  ledgerEntry,
  reason,
  execFn = safeExecFileSync,
}) {
  if (!prNumber) {
    return false;
  }
  ensureGitHubLabel({
    repoDir,
    name: "nightgate-blocked",
    color: "da3633",
    description: "Blocked by NightGate quality gate or policy handbrake",
    execFn,
  });

  const prStr = String(prNumber);
  execFn("gh", ["pr", "edit", prStr, "--add-label", "nightgate-blocked"], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  const blockBody = [
    "### 🚨 NightGate Handbrake Activated (Draft Blocked)",
    "",
    `- **Issue Key:** \`${issue?.key || "unknown"}\``,
    `- **Branch:** \`${branchName}\``,
    `- **Reason:** ${reason || "Failed verification gate"}`,
    `- **Quarantine:** Added to \`DO_NOT_RETRY_TONIGHT\``,
    `- **Ledger SHA-256 Hash:** \`${ledgerEntry?.hash || "N/A"}\``,
  ].join("\n");

  execFn("gh", ["pr", "comment", prStr, "--body", blockBody], {
    cwd: repoDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });

  return true;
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
  prNumber = null,
  prUrl = null,
  filePath = null,
  touchedFiles = [],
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
      filePath,
      touchedFiles,
      prNumber,
      prUrl,
      gateStatus: sonarGateResult.gateStatus,
      ceTaskId: sonarGateResult.ceTaskId ?? null,
      soakPassed: soakResult.passed,
      soakTotal: soakResult.total,
      policyOk: Boolean(policyCheck.ok),
      policyReason: policyCheck.reason || "",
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
    soakResult,
    sonarGateResult,
    policyCheck,
    prNumber,
    prUrl,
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

async function resolveSonarGate({
  mockGateResult,
  policyCheck,
  soakResult,
  sonarConfig,
  branchName,
  pullRequest,
  minSubmittedAt,
}) {
  if (mockGateResult) {
    return mockGateResult;
  }
  if (!policyCheck.ok) {
    return { ok: false, gateStatus: "BLOCKED_POLICY" };
  }
  if (!soakResult.ok) {
    return { ok: false, gateStatus: "SKIPPED_SOAK_FAILED" };
  }
  try {
    if (pullRequest) {
      return await waitForPullRequestQualityGate({
        projectKey: sonarConfig.projectKey,
        token: sonarConfig.token,
        baseUrl: sonarConfig.baseUrl,
        pullRequest,
        minSubmittedAt,
      });
    }
    return await waitForBranchQualityGate({
      projectKey: sonarConfig.projectKey,
      token: sonarConfig.token,
      baseUrl: sonarConfig.baseUrl,
      branch: branchName,
      minSubmittedAt,
    });
  } catch (err) {
    return { ok: false, gateStatus: "ERROR", error: err.message };
  }
}

/**
 * High-level patch verification helper combining test soak, Sonar PR/branch gate checking, and promotion ledger decision.
 */
export async function verifyPatchWithGate({
  runDir,
  issueKey,
  worktreeDir,
  branchName,
  sonarConfig,
  soakRuns = 3,
  existingSoakResult = null,
  policyCheck = { ok: true, reason: "Policy checks passed" },
  pullRequest = null,
  prUrl = null,
  filePath = null,
  touchedFiles = [],
  minSubmittedAt = null,
  mockGateResult = null,
}) {
  const soakResult =
    existingSoakResult ||
    runTestSoak({
      worktreeDir,
      runs: soakRuns,
    });

  const sonarGateResult = await resolveSonarGate({
    mockGateResult,
    policyCheck,
    soakResult,
    sonarConfig,
    branchName,
    pullRequest,
    minSubmittedAt,
  });

  return evaluateAndRecordPromotion({
    runDir,
    issueKey,
    branchName,
    soakResult,
    sonarGateResult,
    policyCheck,
    prNumber: pullRequest,
    prUrl,
    filePath,
    touchedFiles,
  });
}
