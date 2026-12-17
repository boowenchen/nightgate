import { tmpdir } from "node:os";
import { rmSync, mkdirSync, mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync } from "node:fs";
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
    saveProof: false,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--worker") opts.worker = true;
    else if (arg === "--interactive") opts.interactive = true;
    else if (arg === "--save-proof") opts.saveProof = true;
    else if (arg === "--phase" && args[i + 1]) opts.phase = Number.parseInt(args[++i], 10);
    else if (arg === "--run-dir" && args[i + 1]) opts.runDir = args[++i];
    else if (arg === "--repo-dir" && args[i + 1]) opts.repoDir = args[++i];
  }
  return opts;
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, "utf8")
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

function runFixtureTests(cwd) {
  try {
    safeExecFileSync("npm", ["test"], { cwd, stdio: ["ignore", "pipe", "pipe"] });
    return true;
  } catch {
    return false;
  }
}

const opts = parseArgs();

if (opts.worker) {
  const issueKey = "BUG-101";
  const issue = {
    key: issueKey,
    filePath: "src/calc.mjs",
    line: 2,
    rule: "javascript:S100",
    message: "Fix arithmetic bug in add(): returns a - b instead of a + b",
    type: "BUG",
  };

  if (opts.phase === 1) {
    try {
      await runOrResumeIssueWorkflow({
        runDir: opts.runDir,
        repoDir: opts.repoDir,
        issue,
        mode: "judge-sandbox",
        hooks: {
          async onBeforeMechanic() {
            console.log(`READY_FOR_SIGKILL PID=${process.pid}`);
            // Worker genuinely waits for external SIGKILL (from parent supervisor or human judge in --interactive mode)
            await new Promise(() => {
              setInterval(() => {}, 60_000);
            });
          },
        },
      });
    } catch (err) {
      console.error("Worker Phase 1 Error:", err);
      process.exit(1);
    }
  } else if (opts.phase === 2) {
    await runOrResumeIssueWorkflow({
      runDir: opts.runDir,
      repoDir: opts.repoDir,
      issue,
      mode: "judge-sandbox",
    });
  }
  process.exit(0);
}

console.log("=================================================================");
console.log(" NightGate Pull-the-Plug Resiliency Verification (v2)");
console.log(" Scope: Real Omega checkpoint/resume & OS SIGKILL;");
console.log("        simulated Tirion mechanic & SonarCloud gate doubles");
console.log("        for zero-secret judge replay.");
console.log("=================================================================");

const forceClean = process.argv.includes("--force-clean");
const useTempProofDir = !opts.saveProof && !opts.runDir;
const proofDir = opts.runDir
  ? opts.runDir
  : (opts.saveProof
    ? join(process.cwd(), "runs", "pull-the-plug-proof")
    : mkdtempSync(join(tmpdir(), "nightgate-pull-the-plug-proof-")));
const tmpRepoDir = mkdtempSync(join(tmpdir(), "nightgate-pull-the-plug-repo-"));

if (!useTempProofDir) {
  if (opts.runDir && existsSync(proofDir) && readdirSync(proofDir).length > 0 && !forceClean) {
    throw new Error(`Refusing to wipe non-empty custom --run-dir '${proofDir}' without --force-clean`);
  }
  rmSync(proofDir, { recursive: true, force: true });
  mkdirSync(proofDir, { recursive: true });
}
mkdirSync(join(tmpRepoDir, "src"), { recursive: true });
mkdirSync(join(tmpRepoDir, "test"), { recursive: true });

// Setup REAL failing test fixture (add(2, 3) returns -1 instead of 5)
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
  "export function add(a, b) {\n  return a - b;\n}\n"
);

writeFileSync(
  join(tmpRepoDir, "test", "calc.test.mjs"),
  'import assert from "node:assert/strict";\nimport { test } from "node:test";\nimport { add } from "../src/calc.mjs";\n\ntest("add sums two numbers", () => {\n  assert.equal(add(2, 3), 5);\n});\n'
);

safeExecFileSync("git", ["init"], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["config", "user.name", "NightGate Tester"], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["config", "user.email", "tester@nightgate.local"], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["add", "."], { cwd: tmpRepoDir, stdio: "ignore" });
safeExecFileSync("git", ["commit", "-m", "initial commit with failing add() bug"], { cwd: tmpRepoDir, stdio: "ignore" });

const preFixTestFailed = !runFixtureTests(tmpRepoDir);
console.log(`[Pre-Flight] Fixture test fails before repair: ${preFixTestFailed ? "PASS (failing as expected)" : "FAIL"}`);
if (!preFixTestFailed) {
  console.error("FAIL: Fixture test must fail prior to repair!");
  rmSync(tmpRepoDir, { recursive: true, force: true });
  if (useTempProofDir) rmSync(proofDir, { recursive: true, force: true });
  process.exit(1);
}

console.log("[Phase 1] Spawning child worker to execute workflow until pre-mechanic checkpoint...");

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

const phase1Pid = p1.pid;

p1.stderr.on("data", (chunk) => {
  process.stderr.write(chunk);
});

p1.stdout.on("data", (chunk) => {
  const text = chunk.toString();
  process.stdout.write(chunk);
  if (text.includes("READY_FOR_SIGKILL") && !readyForKill) {
    readyForKill = true;
    console.log(`[Phase 1] Detected READY_FOR_SIGKILL from worker PID ${phase1Pid}`);

    const cpPath = join(proofDir, "checkpoints", "BUG-101.checkpoint.json");
    if (!existsSync(cpPath)) {
      console.error("FAIL: Checkpoint file was not written before READY_FOR_SIGKILL!");
      p1.kill("SIGKILL");
      process.exit(1);
    }
    const cpData = JSON.parse(readFileSync(cpPath, "utf8"));
    const completed = cpData?.checkpoint?.completedNodeIds || [];
    console.log(`[Phase 1] Verified atomic checkpoint on disk with completed nodes: ${completed.join(", ")}`);

    if (opts.interactive) {
      console.log("");
      console.log(`>>> INTERACTIVE MODE: Worker PID ${phase1Pid} is paused and waiting.`);
      console.log(`>>> Run in another terminal:  kill -9 ${phase1Pid}`);
      console.log(">>> NightGate will automatically resume Phase 2 as soon as the process dies.");
      console.log("");
    } else {
      console.log(`[Phase 1] Parent supervisor sending OS SIGKILL to worker PID ${phase1Pid}...`);
      p1.kill("SIGKILL");
    }
  }
});

const [p1Code, phase1Signal] = await new Promise((resolve) => {
  p1.on("exit", (code, signal) => resolve([code, signal]));
});

console.log(`[Phase 1] Worker terminated with exit code ${p1Code}, signal ${phase1Signal}`);

if (phase1Signal !== "SIGKILL") {
  console.error(`FAIL: Expected Phase 1 exit signal SIGKILL, got ${phase1Signal}`);
  rmSync(tmpRepoDir, { recursive: true, force: true });
  if (useTempProofDir) rmSync(proofDir, { recursive: true, force: true });
  process.exit(1);
}

console.log("\n[Phase 2] Spawning brand-new child process to resume workflow from checkpoint...");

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
  rmSync(tmpRepoDir, { recursive: true, force: true });
  if (useTempProofDir) rmSync(proofDir, { recursive: true, force: true });
  process.exit(1);
}

const repairedWorktreeDir = join(proofDir, "worktrees", "BUG-101");
const postFixTestPassed = existsSync(repairedWorktreeDir) && runFixtureTests(repairedWorktreeDir);
rmSync(join(proofDir, "worktrees"), { recursive: true, force: true });

generateMorningReport({ runDir: proofDir });

const effects = readJsonl(join(proofDir, "effects.jsonl"));
const shiftLogs = readJsonl(join(proofDir, "shift.jsonl"));
const promotionsPath = join(proofDir, "promotions.jsonl");
const finalCpPath = join(proofDir, "checkpoints", "BUG-101.checkpoint.json");
const finalCp = existsSync(finalCpPath) ? JSON.parse(readFileSync(finalCpPath, "utf8")) : null;
const finalStatus = finalCp?.checkpoint?.phase || "unknown";

const fetchIssueCount = effects.filter((e) => e.effect === "fetch_issue_context").length;
const prepareWorktreeCount = effects.filter((e) => e.effect === "prepare_worktree").length;
const mechanicCount = effects.filter((e) => e.effect === "invoke_tirion_mechanic").length;
const verifyCount = effects.filter((e) => e.effect === "verify_tests_and_sonar_gate").length;
const resumedEvent = shiftLogs.find((l) => l.event === "resumed_from_checkpoint");
const ledgerCheck = verifyLedgerFile(promotionsPath);
const latestEntry = ledgerCheck.entries[ledgerCheck.entries.length - 1];
const promoted = (latestEntry?.decision?.decision ?? latestEntry?.decision?.outcome) === "promote";

const pidsDifferent = phase1Pid !== phase2Pid;
const sigkillVerified = phase1Signal === "SIGKILL";
const finalStatusOk = finalStatus === "finished";
const fetchExecOk = fetchIssueCount === 1;
const prepareExecOk = prepareWorktreeCount === 1;
const mechanicExecOk = mechanicCount === 1;
const verifyExecOk = verifyCount === 1;
const resumedOk = Boolean(resumedEvent);
const ledgerOk = ledgerCheck.valid === true;

const passed =
  sigkillVerified &&
  pidsDifferent &&
  preFixTestFailed &&
  postFixTestPassed &&
  finalStatusOk &&
  promoted &&
  fetchExecOk &&
  prepareExecOk &&
  mechanicExecOk &&
  verifyExecOk &&
  resumedOk &&
  ledgerOk;

console.log("\n=================================================================");
console.log("             PROOF OF RESILIENCY SUMMARY (v2)");
console.log("=================================================================");
console.log(`Mode:                         ${opts.interactive ? "interactive (manual kill -9)" : "automated (parent SIGKILL)"}`);
console.log(`Proof Directory:              ${proofDir}`);
console.log(`Phase 1 PID:                  ${phase1Pid}`);
console.log(`Phase 1 Signal:               ${phase1Signal} (${sigkillVerified ? "PASS" : "FAIL"})`);
console.log(`Phase 2 PID:                  ${phase2Pid} (Different PID: ${pidsDifferent ? "PASS" : "FAIL"})`);
console.log(`Fixture Failed Pre-Fix:       ${preFixTestFailed ? "PASS" : "FAIL"}`);
console.log(`Fixture Passed Post-Fix:      ${postFixTestPassed ? "PASS" : "FAIL"}`);
console.log(`Final Checkpoint Status:      ${finalStatus} (${finalStatusOk ? "PASS" : "FAIL"})`);
console.log(`Promotion Ledger Decision:    ${promoted ? "promote (PASS)" : "NOT PROMOTED (FAIL)"}`);
console.log(`'fetch_issue_context' Count:  ${fetchIssueCount} (expected 1: ${fetchExecOk ? "PASS" : "FAIL"})`);
console.log(`'prepare_worktree' Count:     ${prepareWorktreeCount} (expected 1: ${prepareExecOk ? "PASS" : "FAIL"})`);
console.log(`'invoke_tirion_mechanic' Cnt: ${mechanicCount} (expected 1: ${mechanicExecOk ? "PASS" : "FAIL"})`);
console.log(`'verify_tests_and_sonar' Cnt: ${verifyCount} (expected 1: ${verifyExecOk ? "PASS" : "FAIL"})`);
console.log(`Resumed Event Recorded:       ${resumedOk ? "PASS" : "FAIL"}`);
console.log(`Promotion Ledger Chain Valid: ${ledgerOk ? "PASS" : "FAIL"}`);
console.log("=================================================================\n");

const summary = {
  timestamp: new Date().toISOString(),
  scope: "Real Omega checkpoint/resume & OS SIGKILL; simulated Tirion mechanic & SonarCloud gate doubles",
  mode: opts.interactive ? "interactive" : "automated",
  phase1Pid,
  phase1Signal,
  phase2Pid,
  pidsDifferent,
  preFixTestFailed,
  postFixTestPassed,
  finalStatus,
  promoted,
  effectsCounts: {
    fetch_issue_context: fetchIssueCount,
    prepare_worktree: prepareWorktreeCount,
    invoke_tirion_mechanic: mechanicCount,
    verify_tests_and_sonar_gate: verifyCount,
  },
  resumedEventRecorded: resumedOk,
  ledgerValid: ledgerOk,
  passed,
};

writeFileSync(join(proofDir, "proof-summary.json"), JSON.stringify(summary, null, 2), "utf8");

rmSync(tmpRepoDir, { recursive: true, force: true });
if (useTempProofDir) {
  rmSync(proofDir, { recursive: true, force: true });
}

if (!summary.passed) {
  console.error("PULL-THE-PLUG PROOF TEST FAILED!");
  process.exit(1);
}

console.log("PULL-THE-PLUG PROOF TEST PASSED SUCCESSFULLY!");
process.exit(0);
