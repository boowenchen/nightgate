import { tmpdir } from "node:os";
import { rmSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { safeExecFileSync } from "../src/utils/safe-exec.mjs";
import { runOrResumeIssueWorkflow } from "../src/workflow/shift-workflow.mjs";
import { verifyLedgerFile } from "../src/gate/sonar-gatekeeper.mjs";
import { generateMorningReport } from "../src/report/morning-report.mjs";

function parseArgs() {
  const args = process.argv.slice(2);
  const opts = {
    worker: false,
    phase: 1,
    runDir: null,
    repoDir: null,
    interactive: false,
  };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--worker") opts.worker = true;
    else if (arg === "--interactive") opts.interactive = true;
    else if (arg === "--phase" && args[i + 1]) opts.phase = Number.parseInt(args[++i], 10);
    else if (arg === "--run-dir" && args[i + 1]) opts.runDir = args[++i];
    else if (arg === "--repo-dir" && args[i + 1]) opts.repoDir = args[++i];
  }
  return opts;
}

function readJsonl(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

const opts = parseArgs();

if (opts.worker) {
  const issueKey = "BUG-101";
  const issue = {
    key: issueKey,
    filePath: "src/calc.mjs",
    line: 2,
    rule: "javascript:S100",
    message: "Fix bug in calc.mjs",
    type: "CODE_SMELL",
  };

  if (opts.phase === 1) {
    try {
      await runOrResumeIssueWorkflow({
        runDir: opts.runDir,
        repoDir: opts.repoDir,
        issue,
        mode: "judge-sandbox",
        hooks: {
          async onBeforeMechanic(key) {
            console.log(`READY_FOR_SIGKILL PID=${process.pid}`);
            process.kill(process.pid, "SIGKILL");
          },
        },
      });
    } catch (err) {
      console.error("Worker Phase 1 Error:", err);
      process.exit(1);
    }
  } else if (opts.phase === 2) {
    // Phase 2: Resume issue workflow
    await runOrResumeIssueWorkflow({
      runDir: opts.runDir,
      repoDir: opts.repoDir,
      issue,
      mode: "judge-sandbox",
    });
  }
  process.exit(0);
}

// Orchestrator mode (or --interactive)
console.log("=================================================");
console.log(" NightGate Pull-the-Plug Resiliency Verification ");
console.log("=================================================");

const proofDir = join(process.cwd(), "runs", "pull-the-plug-proof");
const tmpRepoDir = join(tmpdir(), "pull-the-plug-repo");

rmSync(proofDir, { recursive: true, force: true });
rmSync(tmpRepoDir, { recursive: true, force: true });
mkdirSync(proofDir, { recursive: true });
mkdirSync(join(tmpRepoDir, "src"), { recursive: true });
mkdirSync(join(tmpRepoDir, "test"), { recursive: true });

// Setup fixture repository
writeFileSync(
  join(tmpRepoDir, "package.json"),
  JSON.stringify(
    {
      name: "fixture-repo",
      version: "1.0.0",
      type: "module",
      scripts: { test: "node --test test/*.test.mjs" },
    },
    null,
    2
  )
);

writeFileSync(
  join(tmpRepoDir, "src", "calc.mjs"),
  `export function add(a, b) {\n  return a + b; // fixable bug fixture\n}\n`
);

writeFileSync(
  join(tmpRepoDir, "test", "calc.test.mjs"),
  `import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/calc.mjs";\n\ntest("add adds numbers", () => {\n  assert.equal(add(1, 2), 3);\n});\n`
);

safeExecFileSync("git", ["init"], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["config", "user.name", "NightGate Tester"], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["config", "user.email", "tester@nightgate.local"], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["add", "."], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["commit", "-m", "initial commit"], { cwd: tmpRepoDir, stdio: "ignore" });

console.log(`[Phase 1] Spawning child worker to execute workflow until checkpoint...`);

let phase1Pid = null;
let phase1Signal = null;
let readyForKill = false;

const p1 = spawn(
  process.execPath,
  [
    "scripts/pull-the-plug-test.mjs",
    "--worker",
    "--phase",
    "1",
    "--run-dir",
    proofDir,
    "--repo-dir",
    tmpRepoDir,
  ],
  {
    cwd: process.cwd(),
    stdio: ["ignore", "pipe", "pipe"],
  }
);

phase1Pid = p1.pid;

p1.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

p1.stdout.on("data", (chunk) => {
  const text = chunk.toString();
  process.stdout.write(chunk);
  if (text.includes("READY_FOR_SIGKILL") && !readyForKill) {
    readyForKill = true;
    console.log(`[Phase 1] Detected READY_FOR_SIGKILL from PID ${phase1Pid}`);

    // Check checkpoint on disk before killing
    const cpPath = join(proofDir, "checkpoints", "BUG-101.checkpoint.json");
    if (!existsSync(cpPath)) {
      console.error("FAIL: Checkpoint file was not written before READY_FOR_SIGKILL!");
      process.exit(1);
    }
    const cpData = JSON.parse(readFileSync(cpPath, "utf8"));
    const completed = cpData?.checkpoint?.completedNodeIds || [];
    console.log(`[Phase 1] Found checkpoint with completed nodes: ${completed.join(", ")}`);

    console.log(`[Phase 1] Sending SIGKILL to child PID ${phase1Pid}...`);
    p1.kill("SIGKILL");
  }
});

    const [p1Code, p1Signal] = await new Promise((resolve) => {
      p1.on("exit", (code, signal) => resolve([code, signal]));
    });

    phase1Signal = p1Signal;
console.log(`[Phase 1] Child process terminated with exit code ${p1Code}, signal ${phase1Signal}`);

if (phase1Signal !== "SIGKILL") {
  console.error(`FAIL: Expected phase 1 exit signal SIGKILL, got ${phase1Signal}`);
  process.exit(1);
}

console.log(`\n[Phase 2] Spawning brand-new child process to resume workflow from checkpoint...`);

const p2 = spawn(
  process.execPath,
  [
    "scripts/pull-the-plug-test.mjs",
    "--worker",
    "--phase",
    "2",
    "--run-dir",
    proofDir,
    "--repo-dir",
    tmpRepoDir,
  ],
  {
    cwd: process.cwd(),
    stdio: ["ignore", "inherit", "inherit"],
  }
);

const phase2Pid = p2.pid;

const [p2Code] = await new Promise((resolve) => {
  p2.on("exit", (code, signal) => resolve([code, signal]));
});

if (p2Code !== 0) {
  console.error(`FAIL: Phase 2 process exited with non-zero code ${p2Code}`);
  process.exit(1);
}

// Verification assertions
generateMorningReport({ runDir: opts.runDir || proofDir });

const effects = readJsonl(join(proofDir, "effects.jsonl"));
const shiftLogs = readJsonl(join(proofDir, "shift.jsonl"));
const promotionsPath = join(proofDir, "promotions.jsonl");

const fetchIssueCount = effects.filter((e) => e.effect === "fetch_issue_context").length;
const prepareWorktreeCount = effects.filter((e) => e.effect === "prepare_worktree").length;
const resumedEvent = shiftLogs.find((l) => l.event === "resumed_from_checkpoint");
const ledgerCheck = verifyLedgerFile(promotionsPath);

const pidsDifferent = phase1Pid !== phase2Pid;
const sigkillVerified = phase1Signal === "SIGKILL";
const fetchExecOk = fetchIssueCount === 1;
const prepareExecOk = prepareWorktreeCount === 1;
const resumedOk = !!resumedEvent;
const ledgerOk = ledgerCheck.valid === true;

console.log("\n=================================================");
console.log("             PROOF OF RESILIENCY SUMMARY         ");
console.log("=================================================");
console.log(`Phase 1 PID:                 ${phase1Pid}`);
console.log(`Phase 1 Termination Signal:  ${phase1Signal} (${sigkillVerified ? "PASS" : "FAIL"})`);
console.log(`Phase 2 PID:                 ${phase2Pid} (Different PID: ${pidsDifferent ? "PASS" : "FAIL"})`);
console.log(`'fetch_issue_context' Count: ${fetchIssueCount} (expected 1: ${fetchExecOk ? "PASS" : "FAIL"})`);
console.log(`'prepare_worktree' Count:    ${prepareWorktreeCount} (expected 1: ${prepareExecOk ? "PASS" : "FAIL"})`);
console.log(`Resumed Event Recorded:      ${resumedOk ? "PASS" : "FAIL"}`);
console.log(`Promotion Ledger Valid:      ${ledgerOk ? "PASS" : "FAIL"}`);
console.log("=================================================\n");

const summary = {
  timestamp: new Date().toISOString(),
  phase1Pid,
  phase1Signal,
  phase2Pid,
  pidsDifferent,
  effectsCounts: {
    fetch_issue_context: fetchIssueCount,
    prepare_worktree: prepareWorktreeCount,
  },
  resumedEventRecorded: resumedOk,
  ledgerValid: ledgerOk,
  passed: sigkillVerified && pidsDifferent && fetchExecOk && prepareExecOk && resumedOk && ledgerOk,
};

writeFileSync(join(proofDir, "proof-summary.json"), JSON.stringify(summary, null, 2), "utf8");

if (!summary.passed) {
  console.error("PULL-THE-PLUG PROOF TEST FAILED!");
  rmSync(tmpRepoDir, { recursive: true, force: true });
  process.exit(1);
}

rmSync(tmpRepoDir, { recursive: true, force: true });
console.log("PULL-THE-PLUG PROOF TEST PASSED SUCCESSFULLY!");
process.exit(0);
