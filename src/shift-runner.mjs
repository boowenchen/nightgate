/**
 * NightGate 7-Hour Unattended Overnight Shift Runner
 * Production ESM module. SonarQube compliant.
 */

import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { safeExecFileSync } from "./utils/safe-exec.mjs";

import { DEFAULT_POLICY, classifyIssueRisk } from "./config/policy.mjs";
import { NightGateMemoryStore } from "./memory/store.mjs";
import { checkVortexStatus, fetchOpenIssues, fetchSecurityHotspots } from "./connectors/sonarqube.mjs";
import { runTestSoak, verifyLedgerFile, evaluateAndRecordPromotion } from "./gate/sonar-gatekeeper.mjs";
import { runOrResumeIssueWorkflow, appendJsonLine } from "./workflow/shift-workflow.mjs";
import { generateMorningReport } from "./report/morning-report.mjs";

/**
 * Parses CLI arguments.
 */
function parseArgs() {
  const args = process.argv.slice(2);
  const options = {};
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--run-dir" && args[i + 1]) options.runDir = args[++i];
    if (arg === "--repo-dir" && args[i + 1]) options.repoDir = args[++i];
    if (arg === "--project-key" && args[i + 1]) options.projectKey = args[++i];
    if (arg === "--cycles" && args[i + 1]) options.cycles = Number(args[++i]);
    if (arg === "--interval-minutes" && args[i + 1]) options.intervalMinutes = Number(args[++i]);
    if (arg === "--target-hours" && args[i + 1]) options.targetHours = Number(args[++i]);
    if (arg === "--once") options.once = true;
    if (arg === "--mode" && args[i + 1]) options.mode = args[++i];
  }
  return options;
}

/**
 * Sleep helper.
 */
function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

/**
 * Main unattended shift runner orchestrator.
 */
export async function runNightShift(customOptions = {}) {
  const cliOpts = parseArgs();
  const opts = { ...cliOpts, ...customOptions };

  const workflowRunner = opts.workflowRunner || runOrResumeIssueWorkflow;
  const createPr = opts.createPr || defaultCreatePr;

  const repoDir = opts.repoDir || process.env.NIGHTGATE_TARGET_REPO || "/home/ubuntu/dev/contests/nightgate-target-api";
  const projectKey = opts.projectKey || process.env.NIGHTGATE_TARGET_PROJECT || "boowenchen_nightgate-target-api";
  const sonarToken = opts.sonarToken || process.env.SONAR_TOKEN || "";
  const cyclesCount = opts.cycles || Number(process.env.NIGHTGATE_CYCLES || DEFAULT_POLICY.cycleCount);
  const intervalMinutes = opts.intervalMinutes || Number(process.env.NIGHTGATE_INTERVAL_MINUTES || 30);
  const runDir = opts.runDir || process.env.NIGHTGATE_RUN_DIR || join(process.cwd(), "runs", "2026-12-17-nightshift-01");
  const mode = opts.mode || process.env.NIGHTGATE_MODE || "live";

  mkdirSync(runDir, { recursive: true });
  mkdirSync(join(runDir, "state"), { recursive: true });
  mkdirSync(join(runDir, "escalations"), { recursive: true });

  const shiftJsonl = join(runDir, "shift.jsonl");
  const schedulePath = join(runDir, "state", "shift.schedule.json");
  const memoryStore = new NightGateMemoryStore(join(runDir, "memory.json"));

  // Load or initialize shift schedule
  let schedule = {
    startedAt: new Date().toISOString(),
    completedEpochs: [],
    lastUpdatedAt: new Date().toISOString(),
  };

  if (existsSync(schedulePath)) {
    try {
      const raw = readFileSync(schedulePath, "utf8");
      schedule = JSON.parse(raw);
    } catch {
      // Use initial schedule
    }
  }

  appendJsonLine(shiftJsonl, {
    ts: new Date().toISOString(),
    event: "shift_started",
    repoDir,
    projectKey,
    cyclesCount,
    mode,
    pid: process.pid,
  });

  // Handle SIGINT/SIGTERM gracefully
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

  // Initial baseline inspection
  if (sonarToken && mode === "live") {
    try {
      await checkVortexStatus({ projectKey, token: sonarToken });
    } catch {
      // Continue safely if Vortex status fails
    }
  }

  // Initial 3x baseline soak
  runTestSoak({ worktreeDir: repoDir, runs: 3 });

  // Cycle loop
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

    appendJsonLine(shiftJsonl, {
      ts: new Date().toISOString(),
      event: "cycle_started",
      epochId,
      cycleIdx,
    });

    let liveIssues = [];
    let hotspots = [];

    if (opts.candidateIssues && Array.isArray(opts.candidateIssues)) {
      liveIssues = opts.candidateIssues;
    } else if (sonarToken && mode === "live") {
      try {
        liveIssues = await fetchOpenIssues({ projectKey, token: sonarToken });
        hotspots = await fetchSecurityHotspots({ projectKey, token: sonarToken });
      } catch {
        // Fallback
      }
    }

    const allCandidateIssues = [...liveIssues, ...hotspots.map((h) => ({ ...h, type: "SECURITY_HOTSPOT" }))];

    // Pick 1 issue to repair in this cycle
    let pickedIssue = null;
    for (const iss of allCandidateIssues) {
      const issueKey = iss.key;
      const history = await memoryStore.getIssueHistory(issueKey);
      if (history.quarantined || history.lastStatus === "BLOCKED_FOR_HUMAN" || history.lastStatus === "PROMOTED") {
        continue;
      }

      const risk = classifyIssueRisk(iss);
      if (risk.action === "BLOCKED_FOR_HUMAN") {
        // Quarantine & Escalate protected/high-risk issues immediately without stalling shift!
        evaluateAndRecordPromotion({
          runDir,
          issueKey,
          branchName: "quarantined/no-branch",
          producerId: "nightgate-planner",
          soakResult: { ok: true, passed: 0, total: 0 },
          sonarGateResult: { ok: false, gateStatus: "BLOCKED_POLICY" },
          policyCheck: { ok: false, reason: risk.reason },
        });

        const escPath = join(runDir, "escalations", `${issueKey}.md`);
        const escContent = `# 🚨 NightGate Escalation: Issue ${issueKey}\n\n**Reason:** ${risk.reason}\n**File:** ${iss.filePath}\n**Line:** ${iss.line}\n`;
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
          issueKey,
          reason: risk.reason,
        });
        continue;
      }

      pickedIssue = iss;
      break;
    }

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
        });

        if (result.verification?.soakResult) {
          appendJsonLine(shiftJsonl, {
            ts: new Date().toISOString(),
            event: "soak_result",
            cycleId: epochId,
            issueKey: pickedIssue.key,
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

        if (result.verification?.promoted && mode === "live") {
          try {
            createPr({ repoDir, pickedIssue, result });
          } catch {
            // PR creation optional if PR exists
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
          status: "FAILED_ERROR",
          attempts: 1,
          reason: errorMsg,
          cycleId: epochId,
        });
      }
    } else {
      // Verification work in cycles where all candidate issues are already processed
      const soakRes = runTestSoak({ worktreeDir: repoDir, runs: 3 });
      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "soak_result",
        cycleId: epochId,
        soakResult: soakRes,
      });

      const ledgerReport = verifyLedgerFile(join(runDir, "promotions.jsonl"));
      appendJsonLine(shiftJsonl, {
        ts: new Date().toISOString(),
        event: "ledger_verified",
        cycleId: epochId,
        valid: ledgerReport.valid,
      });
    }

    // Mark epoch as completed in shift.schedule.json
    schedule.completedEpochs.push(epochId);
    schedule.lastUpdatedAt = new Date().toISOString();
    writeFileSync(schedulePath, JSON.stringify(schedule, null, 2), "utf8");

    // Generate morning report after every cycle
    generateMorningReport({ runDir, shiftMeta: schedule });

    if (opts.once || cycleIdx === cyclesCount) {
      break;
    }

    // Interval sleep if specified
    if (intervalMinutes > 0 && mode === "live") {
      await sleep(intervalMinutes * 60 * 1000);
    }
  }

  appendJsonLine(shiftJsonl, {
    ts: new Date().toISOString(),
    event: "shift_completed",
    completedEpochs: schedule.completedEpochs,
  });

  return schedule;
}

// CLI execution if run directly
if (process.argv[1] && process.argv[1].endsWith("shift-runner.mjs")) {
  runNightShift().catch((err) => {
    console.error("Shift runner failed:", err);
    process.exit(1);
  });
}
