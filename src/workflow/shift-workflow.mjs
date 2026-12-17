/**
 * Shift Workflow Runner with Omega AgentWorkflowRunner & Atomic Disk Checkpointing.
 */

import { mkdirSync, writeFileSync, renameSync, existsSync, readFileSync } from "node:fs";
import { join, dirname, basename } from "node:path";
import { safeExecFileSync } from "../utils/safe-exec.mjs";

import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineWorkflow,
  inputStep,
  toolStep,
  agentStep,
  outputStep,
  tool,
  chatCompletionsModel,
  echoModel,
} from "@future-agi/omega-core";

import { DEFAULT_POLICY, classifyIssueRisk } from "../config/policy.mjs";
import { NightGateMemoryStore } from "../memory/store.mjs";
import { buildPatchContractPrompt, runTirionMechanic } from "../workers/tirion-mechanic.mjs";
import {
  runTestSoak,
  inspectWorktreeScope,
  computeWorktreeDiffHash,
  createOrFindDraftPr,
  promotePullRequest,
  blockPullRequest,
  verifyPatchWithGate,
  evaluateAndRecordPromotion,
} from "../gate/sonar-gatekeeper.mjs";

/**
 * Appends a JSON-serializable object as a single line to a file.
 * @param {string} filePath
 * @param {object} obj
 */
export function appendJsonLine(filePath, obj) {
  const dir = dirname(filePath);
  if (dir && dir !== "." && dir !== "/") {
    mkdirSync(dir, { recursive: true });
  }
  const line = JSON.stringify(obj) + "\n";
  writeFileSync(filePath, line, { flag: "a", encoding: "utf8" });
}

/**
 * Returns true if an effect for (issueKey, stepName) is already recorded in effects.jsonl.
 * @param {string} effectsPath
 * @param {string} issueKey
 * @param {string} stepName
 * @returns {boolean}
 */
export function hasEffect(effectsPath, issueKey, stepName) {
  if (!effectsPath || !existsSync(effectsPath)) {
    return false;
  }
  try {
    const lines = readFileSync(effectsPath, "utf8").split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const entry = JSON.parse(trimmed);
      if (entry.issueKey === issueKey && (entry.effect === stepName || entry.step === stepName)) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

/**
 * Returns true if an Omega workflow checkpoint has reached a terminal state.
 * @param {any} cp
 * @returns {boolean}
 */
export function isCheckpointTerminal(cp) {
  if (!cp || typeof cp !== "object") {
    return false;
  }
  if (cp.phase === "completed" || cp.phase === "finished" || cp.phase === "failed") {
    return true;
  }
  if (Array.isArray(cp.nextNodeIds) && cp.nextNodeIds.length === 0) {
    return true;
  }
  return Array.isArray(cp.completedNodeIds) && cp.completedNodeIds.includes("final");
}

function saveStepContext(runDir, issueKey, data) {
  const safeKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  const ctxPath = join(runDir, "state", `${safeKey}.context.json`);
  mkdirSync(dirname(ctxPath), { recursive: true });
  let existing = {};
  if (existsSync(ctxPath)) {
    try {
      existing = JSON.parse(readFileSync(ctxPath, "utf8"));
    } catch {
      existing = {};
    }
  }
  const merged = { ...existing, ...data };
  const tmp = `${ctxPath}.tmp`;
  writeFileSync(tmp, JSON.stringify(merged, null, 2), "utf8");
  renameSync(tmp, ctxPath);
}

function loadStepContext(runDir, issueKey) {
  const safeKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "_");
  const ctxPath = join(runDir, "state", `${safeKey}.context.json`);
  if (existsSync(ctxPath)) {
    try {
      return JSON.parse(readFileSync(ctxPath, "utf8"));
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Creates an event handler for AgentWorkflowRunner atomic checkpoint saving.
 * Also persists planner output into step context for resume-safe Planner -> Tirion wiring.
 */
export function createAtomicCheckpointSaver(runDir, issueKey) {
  const checkpointsDir = join(runDir, "checkpoints");
  mkdirSync(checkpointsDir, { recursive: true });

  const cpPath = join(checkpointsDir, `${issueKey}.checkpoint.json`);
  const cpTmpPath = `${cpPath}.tmp`;
  const jsonlPath = join(runDir, "checkpoints.jsonl");

  return function onEvent(event) {
    if (event?.kind === "workflow.checkpointed") {
      const savedAt = new Date().toISOString();
      const cpData = {
        savedAt,
        workflowRunId: event.workflowRunId,
        issueKey,
        checkpoint: event.checkpoint,
      };

      writeFileSync(cpTmpPath, JSON.stringify(cpData, null, 2), "utf8");
      renameSync(cpTmpPath, cpPath);

      const planContent = event.checkpoint?.state?.nodes?.plan_patch?.content;
      if (typeof planContent === "string" && planContent.trim()) {
        saveStepContext(runDir, issueKey, { plannerPlan: planContent.trim() });
      }

      appendJsonLine(jsonlPath, {
        ts: savedAt,
        issueKey,
        phase: event.checkpoint?.phase ?? null,
        superstep: event.checkpoint?.superstep ?? null,
        completed: event.checkpoint?.completedNodeIds ?? [],
        next: event.checkpoint?.nextNodeIds ?? [],
      });
    }
  };
}

/**
 * Loads an incomplete checkpoint for an issue if it exists and is not terminal.
 */
export function loadIncompleteCheckpoint(runDir, issueKey) {
  const cpPath = join(runDir, "checkpoints", `${issueKey}.checkpoint.json`);
  if (!existsSync(cpPath)) {
    return null;
  }
  try {
    const raw = readFileSync(cpPath, "utf8");
    const parsed = JSON.parse(raw);
    const cp = parsed?.checkpoint;
    if (cp && !isCheckpointTerminal(cp)) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Checks whether an issue already has a completed checkpoint or promotion ledger entry in runDir.
 */
export function isIssueCompleted(runDir, issueKey) {
  const cpPath = join(runDir, "checkpoints", `${issueKey}.checkpoint.json`);
  if (existsSync(cpPath)) {
    try {
      const parsed = JSON.parse(readFileSync(cpPath, "utf8"));
      if (isCheckpointTerminal(parsed?.checkpoint)) {
        return true;
      }
    } catch {
      // Ignore unreadable checkpoint
    }
  }

  const promotionsPath = join(runDir, "promotions.jsonl");
  if (existsSync(promotionsPath)) {
    try {
      const lines = readFileSync(promotionsPath, "utf8").split("\n").filter((l) => l.trim());
      for (const line of lines) {
        const entry = JSON.parse(line);
        const entryId =
          entry.decision?.subject?.id ??
          entry.subject?.id ??
          entry.decision?.metadata?.issueKey ??
          entry.metadata?.issueKey ??
          entry.issueKey;
        if (entryId === issueKey) {
          return true;
        }
      }
    } catch {
      // Ignore unreadable promotions file
    }
  }

  return false;
}

function resolveWorkflowIssue(persisted, input, initialIssue) {
  if (persisted?.issue?.filePath) return persisted.issue;
  if (input?.issue?.filePath) return input.issue;
  return initialIssue || persisted?.issue || input;
}

function recordEffect(effectsPath, issueKey, stepName) {
  appendJsonLine(effectsPath, {
    ts: new Date().toISOString(),
    issueKey,
    step: stepName,
    effect: stepName,
    pid: process.pid,
  });
}

function resolveGitHead(cwd) {
  try {
    return safeExecFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    return null;
  }
}

function verifyIsolatedWorktree(worktreeDir, expectedBranch) {
  if (!existsSync(worktreeDir)) {
    throw new Error(`Expected isolated worktree does not exist: ${worktreeDir}`);
  }
  const topLevel = safeExecFileSync("git", ["rev-parse", "--show-toplevel"], {
    cwd: worktreeDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  const currentBranch = safeExecFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
    cwd: worktreeDir,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  if (resolve(topLevel) !== resolve(worktreeDir) || currentBranch !== expectedBranch) {
    throw new Error(
      `Isolated worktree verification failed (topLevel=${topLevel}, branch=${currentBranch}, expected=${expectedBranch})`
    );
  }
}

export function resolveBaseStartRef(repoDir, mode) {
  if (mode === "live") {
    safeExecFileSync("git", ["fetch", "origin", "main"], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    safeExecFileSync("git", ["rev-parse", "--verify", "origin/main"], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return "origin/main";
  }
  return "HEAD";
}

function resolveFailureReason({ policyCheck, soakResult, sonarGateResult }) {
  if (!policyCheck.ok) {
    return policyCheck.reason;
  }
  if (!soakResult.ok) {
    return `Failed local test soak (${soakResult.passed}/${soakResult.total})`;
  }
  return `Failed SonarCloud PR Quality Gate (${sonarGateResult?.gateStatus || "ERROR"})`;
}

function extractFailingTestName(soakResult, fallbackFile) {
  const firstFail = (soakResult?.results || []).find((r) => !r.ok);
  const text = firstFail?.outputTail || "";
  const match = /(test\/[^\s:)]+)/.exec(text);
  return match ? match[1] : (fallbackFile || "unknown-test");
}

function setupDraftPrForLiveMode({ mode, policyCheck, soakResult, worktreeDir, branchName, issue }) {
  if (mode !== "live" || !policyCheck.ok || !soakResult.ok) {
    return { prNumber: null, prUrl: null, minSubmittedAt: null, prSetupError: null };
  }
  const minSubmittedAt = new Date(Date.now() - 5000).toISOString();
  try {
    safeExecFileSync("git", ["push", "-u", "origin", branchName, "--force-with-lease"], {
      cwd: worktreeDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const prInfo = createOrFindDraftPr({
      repoDir: worktreeDir,
      branchName,
      issue,
    });
    return {
      prNumber: prInfo.prNumber,
      prUrl: prInfo.prUrl,
      minSubmittedAt,
      prSetupError: null,
    };
  } catch (err) {
    return {
      prNumber: null,
      prUrl: null,
      minSubmittedAt,
      prSetupError: err?.message || String(err),
    };
  }
}

function resolveMockGateOverride(mode, prSetupError) {
  if (mode === "judge-sandbox") {
    return { ok: true, gateStatus: "OK", ceTaskId: "judge-sandbox-ce", ceStatus: "SUCCESS", conditions: [] };
  }
  if (prSetupError) {
    return { ok: false, gateStatus: "PR_ERROR", error: prSetupError };
  }
  return null;
}

function syncGitHubPrOutcome({
  runDir,
  mode,
  prNumber,
  worktreeDir,
  issue,
  branchName,
  result,
  soakResult,
  policyCheck,
}) {
  if (mode !== "live" || !prNumber) {
    return { synced: false, skipped: true };
  }
  const ledgerEntry = result.ledgerEntry || result.entry;
  try {
    if (result.promoted) {
      promotePullRequest({
        repoDir: worktreeDir,
        prNumber,
        issue,
        branchName,
        ledgerEntry,
        soakResult,
        sonarGateResult: result.sonarGateResult,
        verifiedCommitSha: result.verifiedCommitSha,
      });
    } else {
      const reason = resolveFailureReason({
        policyCheck,
        soakResult,
        sonarGateResult: result.sonarGateResult,
      });
      blockPullRequest({
        repoDir: worktreeDir,
        prNumber,
        issue,
        branchName,
        ledgerEntry,
        reason,
      });
    }
    return { synced: true };
  } catch (err) {
    const errorMsg = err?.message || String(err);
    appendJsonLine(join(runDir, "shift.jsonl"), {
      ts: new Date().toISOString(),
      event: "pr_sync_error",
      issueKey: issue?.key || "unknown",
      prNumber,
      error: errorMsg,
    });
    return { synced: false, error: errorMsg };
  }
}

function resolveLatestPromotionFromLedger(runDir, issueKey) {
  const promotionsPath = join(runDir, "promotions.jsonl");
  if (!existsSync(promotionsPath)) {
    return null;
  }
  try {
    const raw = readFileSync(promotionsPath, "utf8");
    const lines = raw.split("\n").filter((l) => l.trim());
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const entry = JSON.parse(lines[i]);
      const entryId =
        entry.decision?.subject?.id ??
        entry.subject?.id ??
        entry.decision?.metadata?.issueKey ??
        entry.metadata?.issueKey ??
        entry.issueKey;
      if (entryId === issueKey) {
        const rawDecision = entry.decision?.decision ?? entry.decision?.outcome ?? entry.outcome;
        const promoted = rawDecision === "promote" || rawDecision === "PROMOTED";
        const meta = entry.decision?.metadata || entry.metadata || {};
        return {
          promoted,
          decision: entry.decision || entry,
          ledgerEntry: entry,
          seq: entry.seq ?? null,
          hash: entry.hash ?? null,
          prNumber: meta.prNumber ?? null,
          prUrl: meta.prUrl ?? null,
          diffSha256: meta.diffSha256 ?? null,
          verifiedCommitSha: meta.verifiedCommitSha ?? null,
          ...entry,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

function createIsolatedWorktree({ repoDir, branchName, worktreeDir, startRef }) {
  try {
    safeExecFileSync("git", ["worktree", "add", "-b", branchName, worktreeDir, startRef], {
      cwd: repoDir,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return;
  } catch (firstErr) {
    try {
      safeExecFileSync("git", ["worktree", "add", worktreeDir, branchName], {
        cwd: repoDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return;
    } catch (secondErr) {
      const reason = secondErr?.stderr?.toString()?.trim() || firstErr?.stderr?.toString()?.trim() || secondErr?.message || "git worktree add failed";
      throw new Error(`WORKTREE_ISOLATION_FAILED: Refusing to fall back to main repo (${reason})`);
    }
  }
}

function commitWorktreeChanges(worktreeDir, issueKey) {
  if (!existsSync(join(worktreeDir, ".git"))) {
    return { committed: false, commitError: "Worktree is not a valid git repository" };
  }
  try {
    const status = safeExecFileSync("git", ["status", "--porcelain"], {
      cwd: worktreeDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (!status.trim()) {
      return { committed: false, commitError: null };
    }
    safeExecFileSync("git", ["add", "-A"], { cwd: worktreeDir, stdio: ["ignore", "pipe", "pipe"] });
    safeExecFileSync(
      "git",
      ["commit", "-m", `fix(nightgate): repair SonarQube issue ${issueKey}`],
      { cwd: worktreeDir, stdio: ["ignore", "pipe", "pipe"] }
    );
    return { committed: true, commitError: null };
  } catch (err) {
    const errText = err?.stderr?.toString()?.trim() || err?.message || String(err);
    return { committed: false, commitError: `git commit failed: ${errText}` };
  }
}

function evaluateVerificationPolicy({ worktreeDir, baseCommit, issue, persisted, diffSha256, knownDiffHashes }) {
  if (persisted.workerOk === false) {
    return {
      ok: false,
      reason: `Tirion mechanic failed with exit code ${persisted.workerExitCode ?? "non-zero"}`,
      touchedFiles: [],
      violations: ["worker_failed"],
    };
  }
  if (persisted.commitError) {
    return {
      ok: false,
      reason: persisted.commitError,
      touchedFiles: [],
      violations: ["commit_failed"],
    };
  }
  if (!existsSync(join(worktreeDir, ".git"))) {
    return {
      ok: false,
      reason: "Worktree is not a valid git repository (fail-closed scope check)",
      touchedFiles: [],
      violations: ["not_a_git_repo"],
    };
  }
  if (diffSha256 && knownDiffHashes && knownDiffHashes.has(diffSha256)) {
    return {
      ok: false,
      reason: `Duplicate patch diff detected (sha256:${diffSha256.slice(0, 12)}) matches an existing PR in this shift`,
      touchedFiles: [],
      violations: ["duplicate_diff"],
    };
  }
  return inspectWorktreeScope({
    worktreeDir,
    baseCommit,
    targetFilePath: issue.filePath || "",
  });
}

function resolvePlannerPlan(input, persisted) {
  if (typeof input?.plannerPlan === "string") {
    const trimmed = input.plannerPlan.trim();
    if (trimmed && !trimmed.includes("{{nodes.")) {
      return trimmed;
    }
  }
  return typeof persisted?.plannerPlan === "string" ? persisted.plannerPlan.trim() : "";
}

/**
 * Builds issue repair workflow using Omega defineWorkflow.
 */
export function buildIssueWorkflow({
  runDir,
  repoDir,
  targetProjectKey,
  sonarToken,
  mode = "live",
  modelConfig = {},
  hooks = {},
  initialIssue = null,
  knownDiffHashes = null,
}) {
  const providerReg = new ProviderRegistry();
  const toolReg = new ToolRegistry();
  const runtime = new OmegaRuntime({ providers: providerReg, tools: toolReg });

  if (mode === "judge-sandbox" || !modelConfig.apiKey) {
    providerReg.register(echoModel("nightgate-model"));
  } else {
    providerReg.register(
      chatCompletionsModel({
        id: "nightgate-model",
        baseUrl: modelConfig.baseUrl,
        apiKey: modelConfig.apiKey,
        model: modelConfig.model || "gemini-3.6-flash",
        retry: true,
      })
    );
  }

  const memoryStore = new NightGateMemoryStore(join(runDir, "memory.json"));
  const effectsPath = join(runDir, "effects.jsonl");

  toolReg.register(
    tool({
      id: "fetch_issue_context",
      name: "fetch_issue_context",
      description: "Fetches issue file snippet, risk classification, and memory history",
      inputSchema: { type: "object", additionalProperties: true },
      async execute(input) {
        const rawKey = input.issue?.key || input.key || input.issueKey || initialIssue?.key || "unknown-issue";
        const persisted = loadStepContext(runDir, rawKey);
        const issue = { ...(initialIssue || {}), ...(persisted.issue || {}), ...(input.issue || {}), ...(input.filePath ? input : {}) };
        if (!issue.key) issue.key = rawKey;
        const issueKey = issue.key;

        if (hasEffect(effectsPath, issueKey, "fetch_issue_context") && persisted.risk) {
          return {
            issueKey,
            issue,
            filePath: issue.filePath,
            line: issue.line,
            rule: issue.rule,
            message: issue.message,
            risk: persisted.risk,
            snippet: persisted.snippet || "",
            skippedDuplicateEffect: true,
          };
        }

        recordEffect(effectsPath, issueKey, "fetch_issue_context");
        const risk = classifyIssueRisk(issue);
        const history = await memoryStore.getIssueHistory(issueKey);

        let snippet = "";
        const targetPath = join(repoDir, issue.filePath || "");
        if (issue.filePath && existsSync(targetPath)) {
          try {
            const content = readFileSync(targetPath, "utf8");
            const lines = content.split("\n");
            const start = Math.max(0, (issue.line || 1) - 10);
            const end = Math.min(lines.length, (issue.line || 1) + 10);
            snippet = lines.slice(start, end).join("\n");
          } catch {
            snippet = "";
          }
        }

        saveStepContext(runDir, issueKey, { issue, risk, snippet });
        return {
          issueKey,
          issue,
          filePath: issue.filePath,
          line: issue.line,
          rule: issue.rule,
          message: issue.message,
          risk,
          history,
          snippet,
        };
      },
    })
  );

  toolReg.register(
    tool({
      id: "prepare_worktree",
      name: "prepare_worktree",
      description: "Creates or reuses isolated git worktree branch nightgate/<sanitizedKey> (fail-closed)",
      inputSchema: { type: "object", additionalProperties: true },
      async execute(input) {
        const issueKey = input.issueKey || input.issue?.key || "unknown-issue";
        const persisted = loadStepContext(runDir, issueKey);
        const issue = resolveWorkflowIssue(persisted, input, initialIssue);

        if (hasEffect(effectsPath, issueKey, "prepare_worktree") && persisted.worktreeDir) {
          verifyIsolatedWorktree(persisted.worktreeDir, persisted.branchName);
          return {
            branchName: persisted.branchName,
            worktreeDir: persisted.worktreeDir,
            baseCommit: persisted.baseCommit || null,
            alreadyExists: true,
            skippedDuplicateEffect: true,
          };
        }

        const risk = input.fetch_issue_context?.risk || persisted.risk || classifyIssueRisk(issue);
        const sanitizedKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "_");
        const branchName = `nightgate/${sanitizedKey}`;
        const worktreeDir = join(runDir, "worktrees", sanitizedKey);

        if (risk.action === "BLOCKED_FOR_HUMAN") {
          recordEffect(effectsPath, issueKey, "prepare_worktree");
          saveStepContext(runDir, issueKey, { branchName, worktreeDir: null });
          return { skipped: true, reason: "BLOCKED_FOR_HUMAN", branchName, worktreeDir: null };
        }

        mkdirSync(dirname(worktreeDir), { recursive: true });

        if (!existsSync(worktreeDir)) {
          const startRef = resolveBaseStartRef(repoDir, mode);
          createIsolatedWorktree({ repoDir, branchName, worktreeDir, startRef });
        } else {
          verifyIsolatedWorktree(worktreeDir, branchName);
        }

        recordEffect(effectsPath, issueKey, "prepare_worktree");
        const baseCommit = persisted.baseCommit || resolveGitHead(worktreeDir);
        saveStepContext(runDir, issueKey, { branchName, worktreeDir, baseCommit });
        return { branchName, worktreeDir, baseCommit };
      },
    })
  );

  toolReg.register(
    tool({
      id: "invoke_tirion_mechanic",
      name: "invoke_tirion_mechanic",
      description: "Runs Tirion coding worker subagent with Omega Planner plan and strict patch contract",
      inputSchema: { type: "object", additionalProperties: true },
      async execute(input) {
        const issueKey = input.issueKey || input.issue?.key || "unknown-issue";
        const persisted = loadStepContext(runDir, issueKey);
        const issue = resolveWorkflowIssue(persisted, input, initialIssue);
        const worktreeDir = input.prepare_worktree?.worktreeDir || persisted.worktreeDir;
        const branchName = input.prepare_worktree?.branchName || persisted.branchName || `nightgate/${issueKey}`;

        if (hasEffect(effectsPath, issueKey, "invoke_tirion_mechanic") && persisted.workerCompleted) {
          return {
            workerResult: persisted.workerResult || { ok: persisted.workerOk },
            committed: Boolean(persisted.committed),
            worktreeDir,
            branchName,
            skippedDuplicateEffect: true,
          };
        }

        if (typeof hooks.onBeforeMechanic === "function") {
          await hooks.onBeforeMechanic({ issueKey, worktreeDir, branchName });
        }

        recordEffect(effectsPath, issueKey, "invoke_tirion_mechanic");

        const risk = input.fetch_issue_context?.risk || persisted.risk || classifyIssueRisk(issue);
        if (risk.action === "BLOCKED_FOR_HUMAN") {
          return { skipped: true, reason: "BLOCKED_FOR_HUMAN" };
        }

        const plannerPlan = resolvePlannerPlan(input, persisted);
        const promptText = buildPatchContractPrompt(issue, DEFAULT_POLICY, { plannerPlan });

        const workerResult = await runTirionMechanic({
          runDir,
          issueKey,
          worktreeDir,
          promptText,
          sonarEnv: { SONAR_TOKEN: sonarToken },
          mode,
        });

        const commitRes = workerResult.ok
          ? commitWorktreeChanges(worktreeDir, issueKey)
          : { committed: false, commitError: null };

        const headCommitSha = resolveGitHead(worktreeDir);
        const diffSha256 = computeWorktreeDiffHash({
          worktreeDir,
          baseCommit: persisted.baseCommit || null,
        });

        saveStepContext(runDir, issueKey, {
          committed: commitRes.committed,
          commitError: commitRes.commitError,
          workerOk: workerResult.ok,
          workerExitCode: workerResult.exitCode,
          workerCompleted: true,
          headCommitSha,
          diffSha256,
          plannerPlanUsed: Boolean(plannerPlan),
        });

        return {
          workerResult,
          committed: commitRes.committed,
          commitError: commitRes.commitError,
          headCommitSha,
          diffSha256,
          plannerPlanUsed: Boolean(plannerPlan),
          worktreeDir,
          branchName,
        };
      },
    })
  );

  toolReg.register(
    tool({
      id: "verify_tests_and_sonar_gate",
      name: "verify_tests_and_sonar_gate",
      description: "Enforces patch scope policy, runs 3x soak, opens Draft PR for SonarCloud PR gate, and records promotion ledger",
      inputSchema: { type: "object", additionalProperties: true },
      async execute(input) {
        const issueKey = input.issueKey || input.issue?.key || "unknown-issue";
        const persisted = loadStepContext(runDir, issueKey);
        const issue = resolveWorkflowIssue(persisted, input, initialIssue);

        if (hasEffect(effectsPath, issueKey, "verify_tests_and_sonar_gate")) {
          const existingPromo = resolveLatestPromotionFromLedger(runDir, issueKey);
          if (existingPromo) {
            return { ...existingPromo, skippedDuplicateEffect: true };
          }
        }

        recordEffect(effectsPath, issueKey, "verify_tests_and_sonar_gate");

        const risk = input.fetch_issue_context?.risk || persisted.risk || classifyIssueRisk(issue);
        const worktreeDir = input.prepare_worktree?.worktreeDir || persisted.worktreeDir;
        const branchName = input.prepare_worktree?.branchName || persisted.branchName || `nightgate/${issueKey}`;
        const baseCommit = input.prepare_worktree?.baseCommit || persisted.baseCommit || null;

        if (risk.action === "BLOCKED_FOR_HUMAN") {
          const result = evaluateAndRecordPromotion({
            runDir,
            issueKey,
            branchName,
            soakResult: { ok: false, passed: 0, total: 3, results: [] },
            sonarGateResult: { ok: false, gateStatus: "BLOCKED" },
            policyCheck: { ok: false, reason: risk.reason },
            filePath: issue.filePath ?? null,
          });

          await memoryStore.recordIssueOutcome({
            issueKey,
            status: "BLOCKED_FOR_HUMAN",
            attempts: 1,
            reason: risk.reason,
            branch: branchName,
            cycleId: input.cycleId,
          });

          return result;
        }

        const diffSha256 = persisted.diffSha256 || computeWorktreeDiffHash({ worktreeDir, baseCommit });
        const headCommitSha = persisted.headCommitSha || resolveGitHead(worktreeDir);
        const policyCheck = evaluateVerificationPolicy({
          worktreeDir,
          baseCommit,
          issue,
          persisted,
          diffSha256,
          knownDiffHashes,
        });

        const soakResult = policyCheck.ok
          ? runTestSoak({ worktreeDir, runs: 3 })
          : { ok: false, passed: 0, total: 3, results: [], skippedReason: policyCheck.reason };

        if (policyCheck.ok && !soakResult.ok && soakResult.passed > 0) {
          await memoryStore.recordFlakeObservation({
            testFile: extractFailingTestName(soakResult, issue.filePath),
            passedRuns: soakResult.passed,
            totalRuns: soakResult.total,
            cycleId: input.cycleId,
          });
        }

        const { prNumber, prUrl, minSubmittedAt, prSetupError } = setupDraftPrForLiveMode({
          mode,
          policyCheck,
          soakResult,
          worktreeDir,
          branchName,
          issue,
        });

        const mockGateResult = resolveMockGateOverride(mode, prSetupError);

        const result = await verifyPatchWithGate({
          runDir,
          issueKey,
          worktreeDir,
          branchName,
          sonarConfig: {
            projectKey: targetProjectKey,
            token: sonarToken,
          },
          soakRuns: 3,
          existingSoakResult: soakResult,
          policyCheck,
          pullRequest: prNumber,
          prUrl,
          filePath: issue.filePath ?? null,
          touchedFiles: policyCheck.touchedFiles ?? [],
          verifiedCommitSha: headCommitSha,
          diffSha256,
          minSubmittedAt,
          mockGateResult,
        });

        syncGitHubPrOutcome({
          runDir,
          mode,
          prNumber,
          worktreeDir,
          issue,
          branchName,
          result,
          soakResult,
          policyCheck,
        });

        const isDuplicateDiff = policyCheck.violations?.includes("duplicate_diff");
        const status = result.promoted
          ? "PROMOTED"
          : (isDuplicateDiff ? "SUPERSEDED_BY_OPEN_PR" : "DO_NOT_RETRY_TONIGHT");
        const outcomeReason = result.promoted
          ? `Passed policy, 3x soak & SonarCloud PR #${prNumber ?? "sandbox"} gate`
          : resolveFailureReason({
              policyCheck,
              soakResult,
              sonarGateResult: result.sonarGateResult,
            });

        await memoryStore.recordIssueOutcome({
          issueKey,
          status,
          attempts: 1,
          reason: outcomeReason,
          branch: branchName,
          prUrl,
          cycleId: input.cycleId,
        });

        saveStepContext(runDir, issueKey, {
          prNumber,
          prUrl,
          promoted: result.promoted,
          diffSha256,
          verifiedCommitSha: headCommitSha,
        });
        return result;
      },
    })
  );

  const plannerAgent = {
    id: "planner",
    name: "Repair Planner",
    instructions: "Analyze the fetched issue context and produce a concise, concrete repair plan specifying exact changes and tests for Tirion Mechanic.",
    model: "nightgate-model",
    maxTurns: 2,
    inline: true,
  };

  const gatekeeperAgent = {
    id: "gatekeeper",
    name: "Gatekeeper Verdict",
    instructions: "Summarize verification results and issue promotion verdict.",
    model: "nightgate-model",
    maxTurns: 2,
    inline: true,
  };

  const wf = defineWorkflow({
    id: "nightgate-issue-repair",
    name: "NightGate Issue Repair",
    steps: [
      inputStep("start"),
      toolStep("fetch_issue_context", "fetch_issue_context", { arguments: { issueKey: "{{input.issue.key}}" } }),
      agentStep("plan_patch", plannerAgent, { inline: true }),
      toolStep("prepare_worktree", "prepare_worktree", { arguments: { issueKey: "{{input.issue.key}}" } }),
      toolStep("invoke_tirion_mechanic", "invoke_tirion_mechanic", {
        arguments: {
          issueKey: "{{input.issue.key}}",
          plannerPlan: "{{nodes.plan_patch.content}}",
        },
      }),
      toolStep("verify_tests_and_sonar_gate", "verify_tests_and_sonar_gate", { arguments: { issueKey: "{{input.issue.key}}" } }),
      agentStep("gatekeeper_verdict", gatekeeperAgent, { inline: true }),
      outputStep("final"),
    ],
  });

  return { wf, runtime, providerReg, toolReg, effectsPath };
}

/**
 * Executes or resumes a single issue repair workflow.
 */
export async function runOrResumeIssueWorkflow({
  runDir,
  repoDir,
  issue,
  cycleId = "cycle-01",
  targetProjectKey,
  sonarToken,
  mode = "live",
  modelConfig = {},
  hooks = {},
  knownDiffHashes = null,
}) {
  const issueKey = issue.key || issue.issueKey;
  saveStepContext(runDir, issueKey, { issue });
  const saved = loadIncompleteCheckpoint(runDir, issueKey);

  const { wf, runtime, providerReg, toolReg } = buildIssueWorkflow({
    runDir,
    repoDir,
    targetProjectKey,
    sonarToken,
    mode,
    modelConfig,
    hooks,
    initialIssue: issue,
    knownDiffHashes,
  });

  const onEvent = createAtomicCheckpointSaver(runDir, issueKey);
  const runner = new AgentWorkflowRunner({
    runtime,
    providerRegistry: providerReg,
    toolRegistry: toolReg,
    durability: "sync",
    journal: false,
    onEvent,
  });

  const shiftJsonl = join(runDir, "shift.jsonl");
  let workflowOutput = null;
  let resumed = false;

  if (saved) {
    resumed = true;
    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "resumed_from_checkpoint",
      issueKey,
      resumed_from_superstep: saved.checkpoint?.superstep,
      skipped_completed_nodes: saved.checkpoint?.completedNodeIds,
      pid: process.pid,
    });

    workflowOutput = await runner.resume(wf.workflow, { input: saved.checkpoint.state.input }, { checkpoint: saved.checkpoint });
  } else {
    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "started_workflow",
      issueKey,
      cycleId,
      pid: process.pid,
    });

    workflowOutput = await runner.run(wf.workflow, { input: { issue, cycleId, shiftId: basename(runDir) } });
  }

  if (workflowOutput?.status === "failed") {
    const errMsg = workflowOutput?.output?.error || "Omega workflow execution failed";
    throw new Error(errMsg);
  }

  const completedNodeIds = workflowOutput?.completedNodeIds || [];
  let verification = workflowOutput?.nodeResults?.verify_tests_and_sonar_gate?.output || null;
  if (!verification) {
    verification = resolveLatestPromotionFromLedger(runDir, issueKey);
  }

  return {
    resumed,
    issueKey,
    workflowOutput,
    completedNodeIds,
    verification,
  };
}
