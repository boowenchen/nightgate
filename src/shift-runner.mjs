/**
 * NightGate Unattended Overnight Shift Runner.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { loadEnvIfPresent } from "./config/env.mjs";
import { safeExecFileSync } from "./utils/safe-exec.mjs";

import { DEFAULT_POLICY, classifyIssueRisk, normalizeRepoPath } from "./config/policy.mjs";
import { NightGateMemoryStore } from "./memory/store.mjs";
import {
  checkVortexStatus,
  fetchOpenIssues,
  fetchSecurityHotspots,
  fetchQualityGateStatus,
} from "./connectors/sonarqube.mjs";
import { runTestSoak, verifyLedgerFile, evaluateAndRecordPromotion } from "./gate/sonar-gatekeeper.mjs";
import { runOrResumeIssueWorkflow, isIssueCompleted, appendJsonLine } from "./workflow/shift-workflow.mjs";
import { generateMorningReport } from "./report/morning-report.mjs";

/**
 * Parses CLI arguments.
 * @param {string[]} [argv]
 */
export function parseShiftCliArgs(argv = process.argv.slice(2)) {
  const options = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--run-dir" && argv[i + 1]) options.runDir = argv[++i];
    if (arg === "--repo-dir" && argv[i + 1]) options.repoDir = argv[++i];
    if (arg === "--project-key" && argv[i + 1]) options.projectKey = argv[++i];
    if (arg === "--cycles" && argv[i + 1]) options.cycles = Number(argv[++i]);
    if (arg === "--interval-minutes" && argv[i + 1]) options.intervalMinutes = Number(argv[++i]);
    if (arg === "--target-hours" && argv[i + 1]) options.targetHours = Number(argv[++i]);
    if (arg === "--once") options.once = true;
    if (arg === "--resume") options.resume = true;
    if (arg === "--mode" && argv[i + 1]) options.mode = argv[++i];
  }
  return options;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getIssuePriorityRank(issue) {
  const risk = classifyIssueRisk(issue);
  if (risk.action === "BLOCKED_FOR_HUMAN") {
    return 0;
  }
  if (issue?.type === "BUG" || issue?.type === "VULNERABILITY") {
    return 1;
  }
  return 2;
}

/**
 * Sorts candidate issues so protected items quarantine immediately, followed by bugs/vulnerabilities, then code smells.
 * @param {object[]} issues
 * @returns {object[]}
 */
export function prioritizeCandidateIssues(issues) {
  return [...issues].sort((a, b) => getIssuePriorityRank(a) - getIssuePriorityRank(b));
}

function defaultCreatePr({ repoDir, pickedIssue }) {
  const sanitizedKey = pickedIssue.key.replace(/[^a-zA-Z0-9_-]/g, "_");
  const branchName = `nightgate/${sanitizedKey}`;
  safeExecFileSync(
    "gh",
    ["pr", "create", "--title", `fix(nightgate): repair issue ${pickedIssue.key}`, "--body", `Automated NightGate repair for ${pickedIssue.key}`, "--head", branchName],
    { cwd: repoDir, stdio: ["ignore", "pipe", "pipe"] }
  );
}

function extractFailingTestFromSoak(soakRes) {
  const failed = (soakRes?.results || []).find((r) => !r.ok);
  const text = failed?.outputTail || "";
  const match = /(test\/[^\s:)]+)/.exec(text);
  return match ? match[1] : "baseline-suite";
}

/**
 * Runs a baseline 3x test soak inside a fresh detached worktree synced to origin/main (or HEAD if local-only).
 */
export function runOriginMainBaselineSoak({ repoDir, runDir, epochId, mode = "live" }) {
  const baselineDir = join(runDir, "worktrees", `_baseline_${epochId}_${process.pid}`);
  let refUsed = "HEAD";
  let commitSha = null;
  let usedDetachedWorktree = false;

  try {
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
        refUsed = "origin/main";
      } catch (err) {
        return {
          ok: false,
          passed: 0,
          total: 3,
          results: [{ run: 1, ok: false, outputTail: `Failed to fetch origin/main: ${err.message}` }],
          ref: "origin/main",
          commitSha: null,
          detachedWorktree: false,
          fetchFailed: true,
        };
      }
    }

    let hasCommit = false;
    try {
      commitSha = safeExecFileSync("git", ["rev-parse", refUsed], {
        cwd: repoDir,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim();
      hasCommit = Boolean(commitSha);
    } catch {
      hasCommit = false;
    }

    let targetWorktree = repoDir;
    if (hasCommit) {
      mkdirSync(join(runDir, "worktrees"), { recursive: true });
      rmSync(baselineDir, { recursive: true, force: true });
      safeExecFileSync("git", ["worktree", "add", "--detach", baselineDir, refUsed], {
        cwd: repoDir,
        stdio: ["ignore", "pipe", "pipe"],
      });
      usedDetachedWorktree = true;
      targetWorktree = baselineDir;
    }

    const soakRes = runTestSoak({ worktreeDir: targetWorktree, runs: 3 });
    return {
      ...soakRes,
      ref: refUsed,
      commitSha,
      detachedWorktree: usedDetachedWorktree,
    };
  } finally {
    if (usedDetachedWorktree) {
      try {
        safeExecFileSync("git", ["worktree", "remove", "--force", baselineDir], {
          cwd: repoDir,
          stdio: ["ignore", "pipe", "pipe"],
        });
      } catch {
        rmSync(baselineDir, { recursive: true, force: true });
      }
    }
  }
}

function reconstructShiftTrackingFromLedger(runDir, schedule) {
  const openPrFiles = { ...(schedule.openPrFiles || {}) };
  const knownDiffHashes = new Set(Array.isArray(schedule.knownDiffHashes) ? schedule.knownDiffHashes : []);
  const ledger = verifyLedgerFile(join(runDir, "promotions.jsonl"));

  for (const entry of ledger.entries) {
    const decisionVal = entry?.decision?.decision ?? entry?.decision?.outcome;
    if (decisionVal !== "promote" && decisionVal !== "PROMOTED") {
      continue;
    }
    const meta = entry?.decision?.metadata || {};
    const fp = normalizeRepoPath(meta.filePath || "");
    if (fp && !openPrFiles[fp]) {
      openPrFiles[fp] = {
        issueKey: meta.issueKey || entry?.decision?.subject?.id || "unknown",
        prNumber: meta.prNumber ?? null,
        prUrl: meta.prUrl ?? null,
        branchName: meta.branchName ?? null,
      };
    }
    if (meta.diffSha256) {
      knownDiffHashes.add(meta.diffSha256);
    }
  }

  return { openPrFiles, knownDiffHashes };
}

async function selectNextIssue({
  candidateIssues,
  memoryStore,
  runDir,
  epochId,
  shiftJsonl,
  openPrFiles,
}) {
  const ordered = prioritizeCandidateIssues(candidateIssues);

  for (const iss of ordered) {
    const issueKey = iss.key;
    const skipCheck = await memoryStore.shouldSkipIssue(issueKey);
    if (skipCheck.skip || isIssueCompleted(runDir, issueKey)) {
      continue;
    }

    const risk = classifyIssueRisk(iss);
    if (risk.action === "BLOCKED_FOR_HUMAN") {
      evaluateAndRecordPromotion({
        runDir,
        issueKey,
        branchName: "quarantined/no-branch",
        producerId: "nightgate-planner",
        soakResult: { ok: false, passed: 0, total: 0 },
        sonarGateResult: { ok: false, gateStatus: "BLOCKED_POLICY" },
        policyCheck: { ok: false, reason: risk.reason },
        filePath: iss.filePath ?? null,
      });

      const escPath = join(runDir, "escalations", `${issueKey}.md`);
      const escContent = [
        `# NightGate Escalation: Issue ${issueKey}`,
        "",
        `- **Reason:** ${risk.reason}`,
        `- **File:** \`${iss.filePath}\``,
        `- **Line:** ${iss.line ?? "N/A"}`,
        `- **Rule:** \`${iss.rule || "unknown"}\``,
        `- **Message:** ${iss.message || ""}`,
      ].join("\n") + "\n";
      writeFileSync(escPath, escContent, "utf8");

      await memoryStore.recordIssueOutcome({
        issueKey,
        status: "BLOCKED_FOR_HUMAN",
        attempts: 1,
        reason: risk.reason,
        cycleId: epochId,
      });

      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "issue_quarantined_high_risk",
        cycleId: epochId,
        issueKey,
        filePath: iss.filePath ?? null,
        line: iss.line ?? null,
        rule: iss.rule ?? null,
        reason: risk.reason,
      });
      continue;
    }

    const normFile = normalizeRepoPath(iss.filePath || "");
    if (normFile && openPrFiles[normFile]) {
      const existing = openPrFiles[normFile];
      const reason = `Suppressed: file '${normFile}' already has open PR ${existing.prNumber ? `#${existing.prNumber}` : existing.issueKey} in this shift`;

      await memoryStore.recordIssueOutcome({
        issueKey,
        status: "SUPERSEDED_BY_OPEN_PR",
        attempts: 1,
        reason,
        branch: existing.branchName ?? null,
        prUrl: existing.prUrl ?? null,
        cycleId: epochId,
      });

      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "issue_suppressed_duplicate_file",
        cycleId: epochId,
        issueKey,
        filePath: normFile,
        existingIssueKey: existing.issueKey,
        existingPrNumber: existing.prNumber ?? null,
        existingPrUrl: existing.prUrl ?? null,
        reason,
      });
      continue;
    }

    return iss;
  }

  return null;
}

async function fetchCandidatesForCycle({ opts, sonarToken, mode, projectKey, epochId, shiftJsonl }) {
  if (opts.candidateIssues && Array.isArray(opts.candidateIssues)) {
    return { candidates: opts.candidateIssues, queryError: null };
  }
  if (!sonarToken || mode !== "live") {
    return { candidates: [], queryError: null };
  }
  try {
    const [liveIssues, hotspots] = await Promise.all([
      fetchOpenIssues({ projectKey, token: sonarToken }),
      fetchSecurityHotspots({ projectKey, token: sonarToken }),
    ]);
    return {
      candidates: [...liveIssues, ...hotspots.map((h) => ({ ...h, type: "SECURITY_HOTSPOT" }))],
      queryError: null,
    };
  } catch (err) {
    const errorMsg = err?.message || String(err);
    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "sonar_query_failed",
      cycleId: epochId,
      projectKey,
      error: errorMsg,
    });
    return { candidates: [], queryError: errorMsg };
  }
}

async function checkAndRecordMainQualityGate({ sonarToken, mode, projectKey, epochId, shiftJsonl }) {
  if (!sonarToken || mode !== "live") {
    return null;
  }
  try {
    const gate = await fetchQualityGateStatus({ projectKey, token: sonarToken });
    const record = {
      status: gate.status || "UNKNOWN",
      conditions: gate.conditions || [],
      checkedAt: new Date().toISOString(),
      projectKey,
    };
    appendJsonLine(shiftJsonl, {
      ts: record.checkedAt,
      event: "main_quality_gate_checked",
      cycleId: epochId,
      ...record,
    });
    return record;
  } catch (err) {
    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "main_quality_gate_error",
      cycleId: epochId,
      projectKey,
      error: err?.message || String(err),
    });
    return null;
  }
}

function resolvePlannedCycles({ opts, intervalMinutes, targetHours }) {
  if (opts.cycles && Number.isFinite(opts.cycles) && opts.cycles > 0) {
    return Math.floor(opts.cycles);
  }
  if (targetHours > 0 && intervalMinutes > 0) {
    return Math.max(1, Math.ceil((targetHours * 60) / intervalMinutes) + 1);
  }
  return Number(process.env.NIGHTGATE_CYCLES || DEFAULT_POLICY.cycleCount);
}

/**
 * Main unattended shift runner orchestrator.
 */
export async function runNightShift(customOptions = {}) {
  loadEnvIfPresent();

  const cliOpts = parseShiftCliArgs();
  const opts = { ...cliOpts, ...customOptions };

  const workflowRunner = opts.workflowRunner || runOrResumeIssueWorkflow;
  const createPr = opts.createPr || defaultCreatePr;

  const repoDir = opts.repoDir || process.env.NIGHTGATE_TARGET_REPO || "";
  if (!repoDir) {
    throw new Error("Target repository directory is required (--repo-dir or NIGHTGATE_TARGET_REPO)");
  }

  const projectKey = opts.projectKey || process.env.NIGHTGATE_TARGET_PROJECT || "";
  const sonarToken = opts.sonarToken ?? process.env.SONAR_TOKEN ?? "";
  const intervalMinutes = opts.intervalMinutes ?? Number(process.env.NIGHTGATE_INTERVAL_MINUTES || 30);
  const targetHours = opts.targetHours ?? Number(process.env.NIGHTGATE_TARGET_HOURS || 0);
  const cyclesCount = resolvePlannedCycles({ opts, intervalMinutes, targetHours });
  const defaultShiftId = `shift-${new Date().toISOString().slice(0, 10)}`;
  const runDir = opts.runDir || process.env.NIGHTGATE_RUN_DIR || join(process.cwd(), "runs", defaultShiftId);
  const mode = opts.mode || process.env.NIGHTGATE_MODE || "live";

  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(runDir, "state"), { recursive: true });
  mkdirSync(join(runDir, "escalations"), { recursive: true });

  const shiftJsonl = join(runDir, "shift.jsonl");
  const schedulePath = join(runDir, "state", "shift.schedule.json");
  const memoryStore = new NightGateMemoryStore(join(runDir, "memory.json"));

  let schedule = {
    startedAt: new Date().toISOString(),
    completedEpochs: [],
    cyclesCount,
    intervalMinutes,
    targetHours,
    openPrFiles: {},
    knownDiffHashes: [],
    mainQualityGate: null,
    lastUpdatedAt: new Date().toISOString(),
  };

  if (existsSync(schedulePath)) {
    try {
      schedule = { ...schedule, ...JSON.parse(readFileSync(schedulePath, "utf8")) };
    } catch {
      // Keep initial schedule
    }
  }

  const { openPrFiles, knownDiffHashes } = reconstructShiftTrackingFromLedger(runDir, schedule);
  schedule.openPrFiles = openPrFiles;
  schedule.knownDiffHashes = [...knownDiffHashes];
  schedule.cyclesCount = cyclesCount;

  appendJsonLine(shiftJsonl, {
    ts: new Date().toISOString(),
    event: "shift_started",
    repoDir,
    projectKey,
    cyclesCount,
    intervalMinutes,
    targetHours,
    mode,
    pid: process.pid,
  });

  const cleanup = () => {
    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "shift_interrupted",
      pid: process.pid,
    });
    process.exit(0);
  };
  process.on("SIGTERM", cleanup);
  process.on("SIGINT", cleanup);

  if (sonarToken && mode === "live") {
    try {
      const vortex = checkVortexStatus({ cwd: repoDir });
      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "vortex_status_checked",
        ready: vortex.ready,
        exitCode: vortex.exitCode,
      });
    } catch {
      // Non-fatal preflight telemetry
    }
  }

  const shiftStartMs = new Date(schedule.startedAt).getTime();

  for (let cycleIdx = 1; cycleIdx <= cyclesCount; cycleIdx += 1) {
    const epochId = `cycle-${String(cycleIdx).padStart(2, "0")}`;

    if (schedule.completedEpochs.includes(epochId)) {
      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "cycle_skipped_already_completed",
        epochId,
      });
      continue;
    }

    const cycleStartMs = Date.now();
    appendJsonLine(shiftJsonl, {
      ts: new Date(cycleStartMs).toISOString(),
      event: "cycle_started",
      epochId,
      cycleIdx,
    });

    const gateRecord = await checkAndRecordMainQualityGate({
      sonarToken,
      mode,
      projectKey,
      epochId,
      shiftJsonl,
    });
    if (gateRecord) {
      schedule.mainQualityGate = gateRecord;
    }

    const { candidates, queryError } = await fetchCandidatesForCycle({
      opts,
      sonarToken,
      mode,
      projectKey,
      epochId,
      shiftJsonl,
    });

    const pickedIssue = queryError
      ? null
      : await selectNextIssue({
          candidateIssues: candidates,
          memoryStore,
          runDir,
          epochId,
          shiftJsonl,
          openPrFiles,
        });

    if (pickedIssue) {
      try {
        const modelConfig = {
          baseUrl: process.env.OPENAI_BASE_URL || "",
          apiKey: process.env.OPENAI_API_KEY || "",
          model: process.env.NIGHTGATE_MODEL || "gemini-3.6-flash",
        };

        const result = await workflowRunner({
          runDir,
          repoDir,
          issue: pickedIssue,
          cycleId: epochId,
          targetProjectKey: projectKey,
          sonarToken,
          mode,
          modelConfig,
          knownDiffHashes,
        });

        if (result.verification?.soakResult) {
          appendJsonLine(shiftJsonl, {
            ts: new Date().toISOString(),
            event: "soak_result",
            cycleId: epochId,
            issueKey: pickedIssue.key,
            baseline: false,
            soakResult: result.verification.soakResult,
          });
        }

        if (result.verification?.ledgerReport) {
          appendJsonLine(shiftJsonl, {
            ts: new Date().toISOString(),
            event: "ledger_verified",
            cycleId: epochId,
            issueKey: pickedIssue.key,
            valid: result.verification.ledgerReport.valid,
          });
        }

        if (result.verification?.promoted) {
          const normFile = normalizeRepoPath(pickedIssue.filePath || "");
          if (normFile) {
            openPrFiles[normFile] = {
              issueKey: pickedIssue.key,
              prNumber: result.verification.prNumber ?? null,
              prUrl: result.verification.prUrl ?? null,
              branchName: result.verification.decision?.subject?.ref || `nightgate/${pickedIssue.key}`,
            };
          }
          if (result.verification.diffSha256) {
            knownDiffHashes.add(result.verification.diffSha256);
          }
        }

        if (result.verification?.promoted && mode === "live" && (opts.createPr || !result.verification?.prUrl)) {
          try {
            createPr({ repoDir, pickedIssue, result });
          } catch {
            // PR creation optional if PR already exists
          }
        }
      } catch (err) {
        const errorMsg = err?.message || String(err);
        appendJsonLine(shiftJsonl, {
          ts: new Date().toISOString(),
          event: "issue_cycle_error",
          cycleId: epochId,
          issueKey: pickedIssue.key,
          error: errorMsg,
        });

        await memoryStore.recordIssueOutcome({
          issueKey: pickedIssue.key,
          status: "DO_NOT_RETRY_TONIGHT",
          attempts: 1,
          reason: errorMsg,
          cycleId: epochId,
        });
      }
    } else {
      let idleReason = "all_issues_handled";
      if (queryError) {
        idleReason = "sonar_query_failed";
      } else if (candidates.length === 0) {
        idleReason = "no_open_issues";
      }

      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "cycle_idle",
        cycleId: epochId,
        reason: idleReason,
        totalOpenIssuesSeen: candidates.length,
        queryError,
      });

      const soakRes = runOriginMainBaselineSoak({ repoDir, runDir, epochId, mode });
      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "soak_result",
        cycleId: epochId,
        baseline: true,
        ref: soakRes.ref,
        commitSha: soakRes.commitSha,
        soakResult: soakRes,
      });

      if (!soakRes.ok) {
        await memoryStore.recordFlakeObservation({
          testFile: extractFailingTestFromSoak(soakRes),
          passedRuns: soakRes.passed,
          totalRuns: soakRes.total,
          cycleId: epochId,
        });
      }

      const ledgerReport = verifyLedgerFile(join(runDir, "promotions.jsonl"));
      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "ledger_verified",
        cycleId: epochId,
        valid: ledgerReport.valid,
      });
    }

    const activeMs = Date.now() - cycleStartMs;
    const elapsedMs = Date.now() - shiftStartMs;
    const reachedTargetHours = targetHours > 0 && elapsedMs >= targetHours * 3600 * 1000;
    const willContinue = !opts.once && cycleIdx < cyclesCount && !reachedTargetHours;
    const plannedSleepMs = willContinue && intervalMinutes > 0 && mode === "live"
      ? intervalMinutes * 60 * 1000
      : 0;

    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "cycle_completed",
      epochId,
      cycleIdx,
      activeMs,
      plannedSleepMs,
    });

    schedule.completedEpochs.push(epochId);
    schedule.openPrFiles = openPrFiles;
    schedule.knownDiffHashes = [...knownDiffHashes];
    schedule.lastUpdatedAt = new Date().toISOString();
    writeFileSync(schedulePath, JSON.stringify(schedule, null, 2), "utf8");

    generateMorningReport({ runDir, shiftMeta: schedule });

    if (!willContinue) {
      break;
    }

    if (plannedSleepMs > 0) {
      await sleep(plannedSleepMs);
    }
  }

  appendJsonLine(shiftJsonl, {
    ts: new Date().toISOString(),
    event: "shift_completed",
    completedEpochs: schedule.completedEpochs,
  });

  generateMorningReport({ runDir, shiftMeta: { ...schedule, endedAt: new Date().toISOString() } });
  return schedule;
}

if (process.argv[1] && process.argv[1].endsWith("shift-runner.mjs")) {
  runNightShift().catch((err) => {
    console.error("Shift runner failed:", err);
    process.exit(1);
  });
}
