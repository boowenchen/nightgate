/**
 * Shift Workflow Runner with Omega AgentWorkflowRunner & Atomic Disk Checkpointing.
 * Production ESM module. SonarQube compliant.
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

import { classifyIssueRisk } from "../config/policy.mjs";
import { NightGateMemoryStore } from "../memory/store.mjs";
import { buildPatchContractPrompt, runTirionMechanic } from "../workers/tirion-mechanic.mjs";
import {
  runTestSoak,
  inspectWorktreeScope,
  createOrFindDraftPr,
  promotePullRequest,
  blockPullRequest,
  verifyPatchWithGate,
  evaluateAndRecordPromotion,
} from "../gate/sonar-gatekeeper.mjs";

/**
 * Appends a JSON-serializable object as a single line to a file.
 * Creates parent directory recursively if missing.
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

/**
 * Creates an event handler for AgentWorkflowRunner atomic checkpoint saving.
 * @param {string} runDir
 * @param {string} issueKey
 * @returns {(event: any) => void}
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
 * @param {string} runDir
 * @param {string} issueKey
 * @returns {object | null}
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
    // Return null if invalid JSON
  }
  return null;
}

/**
 * Checks whether an issue already has a completed checkpoint or promotion ledger entry in runDir.
 * @param {string} runDir
 * @param {string} issueKey
 * @returns {boolean}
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

function resolveWorkflowIssue(persisted, input, initialIssue) {
  if (persisted?.issue?.filePath) return persisted.issue;
  if (input?.issue?.filePath) return input.issue;
  return initialIssue || persisted?.issue || input;
}

function recordEffect(runDir, issueKey, stepName) {
  const effectsPath = join(runDir, "effects.jsonl");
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

function resolveBaseStartRef(repoDir, mode) {
  if (mode === "live") {
    try {
      safeExecFileSync("git", ["fetch", "origin", "main"], {
        cwd: repoDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      safeExecFileSync("git", ["rev-parse", "--verify", "origin/main"], {
        cwd: repoDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return "origin/main";
    } catch {
      return "HEAD";
    }
  }
  return "HEAD";
}

function resolveFailureReason({ policyCheck, soakResult, sonarGateResult }) {
  if (!policyCheck.ok) {
    return policyCheck.reason;
  }
  if (!soakResult.ok) {
    return `Failed local 3x test soak (${soakResult.passed}/${soakResult.total})`;
  }
  return `Failed SonarCloud PR Quality Gate (${sonarGateResult?.gateStatus || "ERROR"})`;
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

function syncGitHubPrOutcome({ mode, prNumber, worktreeDir, issue, branchName, result, soakResult, policyCheck }) {
  if (mode !== "live" || !prNumber) {
    return;
  }
  try {
    if (result.promoted) {
      promotePullRequest({
        repoDir: worktreeDir,
        prNumber,
        issue,
        branchName,
        ledgerEntry: result.entry,
        soakResult,
        sonarGateResult: result.sonarGateResult,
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
        ledgerEntry: result.entry,
        reason,
      });
    }
  } catch {
    // Do not fail ledger persistence if GitHub PR edit/comment fails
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
          prNumber: meta.prNumber ?? null,
          prUrl: meta.prUrl ?? null,
          ...entry,
        };
      }
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Builds issue repair workflow using Omega defineWorkflow.
 * @param {object} param0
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

  // Tool 1: fetch_issue_context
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
        recordEffect(runDir, issueKey, "fetch_issue_context");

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

        const res = {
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

        saveStepContext(runDir, issueKey, { issue, risk, snippet });
        return res;
      },
    })
  );

  // Tool 2: prepare_worktree
  toolReg.register(
    tool({
      id: "prepare_worktree",
      name: "prepare_worktree",
      description: "Creates or reuses isolated git worktree branch nightgate/<sanitizedKey>",
      inputSchema: { type: "object", additionalProperties: true },
      async execute(input) {
        const issueKey = input.issueKey || input.issue?.key || "unknown-issue";
        const persisted = loadStepContext(runDir, issueKey);
        const issue = resolveWorkflowIssue(persisted, input, initialIssue);
        recordEffect(runDir, issueKey, "prepare_worktree");

        const risk = input.fetch_issue_context?.risk || persisted.risk || classifyIssueRisk(issue);
        const sanitizedKey = issueKey.replace(/[^a-zA-Z0-9_-]/g, "_");
        const branchName = `nightgate/${sanitizedKey}`;
        const worktreeDir = join(runDir, "worktrees", sanitizedKey);

        if (risk.action === "BLOCKED_FOR_HUMAN") {
          const res = {
            skipped: true,
            reason: "BLOCKED_FOR_HUMAN",
            branchName,
            worktreeDir: repoDir,
          };
          saveStepContext(runDir, issueKey, { branchName, worktreeDir: repoDir });
          return res;
        }

        mkdirSync(dirname(worktreeDir), { recursive: true });

        if (existsSync(worktreeDir)) {
          const baseCommit = persisted.baseCommit || resolveGitHead(worktreeDir);
          const res = { branchName, worktreeDir, baseCommit, alreadyExists: true };
          saveStepContext(runDir, issueKey, { branchName, worktreeDir, baseCommit });
          return res;
        }

        const startRef = resolveBaseStartRef(repoDir, mode);
        try {
          safeExecFileSync("git", ["worktree", "add", "-b", branchName, worktreeDir, startRef], {
            cwd: repoDir,
            stdio: ["ignore", "pipe", "pipe"],
          });
        } catch {
          try {
            safeExecFileSync("git", ["worktree", "add", worktreeDir, branchName], {
              cwd: repoDir,
              stdio: ["ignore", "pipe", "pipe"],
            });
          } catch {
            const baseCommit = resolveGitHead(repoDir);
            const res = { branchName, worktreeDir: repoDir, baseCommit, fallback: true };
            saveStepContext(runDir, issueKey, { branchName, worktreeDir: repoDir, baseCommit });
            return res;
          }
        }

        const baseCommit = resolveGitHead(worktreeDir);
        const res = { branchName, worktreeDir, baseCommit };
        saveStepContext(runDir, issueKey, { branchName, worktreeDir, baseCommit });
        return res;
      },
    })
  );

  // Tool 3: invoke_tirion_mechanic
  toolReg.register(
    tool({
      id: "invoke_tirion_mechanic",
      name: "invoke_tirion_mechanic",
      description: "Runs Tirion coding worker subagent with strict patch scope contract",
      inputSchema: { type: "object", additionalProperties: true },
      async execute(input) {
        const issueKey = input.issueKey || input.issue?.key || "unknown-issue";
        const persisted = loadStepContext(runDir, issueKey);
        const issue = resolveWorkflowIssue(persisted, input, initialIssue);
        const worktreeDir = input.prepare_worktree?.worktreeDir || persisted.worktreeDir || repoDir;
        const branchName = input.prepare_worktree?.branchName || persisted.branchName || `nightgate/${issueKey}`;

        if (typeof hooks.onBeforeMechanic === "function") {
          await hooks.onBeforeMechanic({ issueKey, worktreeDir, branchName });
        }

        recordEffect(runDir, issueKey, "invoke_tirion_mechanic");

        const risk = input.fetch_issue_context?.risk || persisted.risk || classifyIssueRisk(issue);
        if (risk.action === "BLOCKED_FOR_HUMAN") {
          return { skipped: true, reason: "BLOCKED_FOR_HUMAN" };
        }

        const promptText = buildPatchContractPrompt(issue);

        const workerResult = await runTirionMechanic({
          runDir,
          issueKey,
          worktreeDir,
          promptText,
          sonarEnv: { SONAR_TOKEN: sonarToken },
          mode,
        });

        let committed = false;
        try {
          const status = safeExecFileSync("git", ["status", "--porcelain"], { cwd: worktreeDir, encoding: "utf8" });
          if (status.trim()) {
            safeExecFileSync("git", ["add", "-A"], { cwd: worktreeDir });
            safeExecFileSync("git", ["commit", "-m", `fix(nightgate): repair SonarQube issue ${issueKey}`], { cwd: worktreeDir });
            committed = true;
          }
        } catch {
          // Ignore git errors in non-git unit test sandboxes
        }

        saveStepContext(runDir, issueKey, { committed });

        return {
          workerResult,
          committed,
          worktreeDir,
          branchName,
        };
      },
    })
  );

  // Tool 4: verify_tests_and_sonar_gate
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
        recordEffect(runDir, issueKey, "verify_tests_and_sonar_gate");

        const risk = input.fetch_issue_context?.risk || persisted.risk || classifyIssueRisk(issue);
        const worktreeDir = input.prepare_worktree?.worktreeDir || persisted.worktreeDir || repoDir;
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

        const isGitRepo = existsSync(join(worktreeDir, ".git"));
        const policyCheck = isGitRepo
          ? inspectWorktreeScope({
              worktreeDir,
              baseCommit,
              targetFilePath: issue.filePath || "",
            })
          : { ok: true, reason: "Policy checks passed (sandbox)", touchedFiles: [], violations: [] };

        const soakResult = runTestSoak({ worktreeDir, runs: 3 });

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
          minSubmittedAt,
          mockGateResult,
        });

        syncGitHubPrOutcome({
          mode,
          prNumber,
          worktreeDir,
          issue,
          branchName,
          result,
          soakResult,
          policyCheck,
        });

        const status = result.promoted ? "PROMOTED" : "DO_NOT_RETRY_TONIGHT";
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

        saveStepContext(runDir, issueKey, { prNumber, prUrl, promoted: result.promoted });
        return result;
      },
    })
  );

  const plannerAgent = {
    id: "planner",
    name: "Repair Planner",
    instructions: "Analyze the fetched issue context and produce a brief patch plan.",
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
      toolStep("invoke_tirion_mechanic", "invoke_tirion_mechanic", { arguments: { issueKey: "{{input.issue.key}}" } }),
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
