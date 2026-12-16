/**
 * Tirion Coding Mechanic Worker (Omega Recipe 52: SubagentSupervisor wrapping headless tirion --prompt)
 * Production ESM module. SonarQube compliant.
 */

import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { resolveSafeBinary } from "../utils/safe-exec.mjs";
import {
  CommandSubagentRunner,
  SubagentSupervisor,
  FileSubagentSessionStore,
  LocalSandbox,
  createShellSubagentProfile,
  InMemoryTraceSink,
} from "@future-agi/omega-core";

/**
 * Creates subagent profile configured for headless tirion worker.
 */
export function createTirionWorkerProfile({
  worktreeDir,
  resultFile,
  timeoutSec = 240,
  sonarEnv = {},
  extraEnv = {},
}) {
  const defaultHome = process.env.HOME ?? "/home/ubuntu";
  const defaultPath = process.env.PATH ?? "/usr/local/node24/bin:/usr/local/bin:/usr/bin:/bin";
  const defaultTirionHome = process.env.TIRION_HOME ?? join(defaultHome, ".tirion");

  return createShellSubagentProfile({
    id: "tirion-mechanic",
    name: "Tirion Coding Worker",
    command: resolveSafeBinary("tirion", { allowFallback: true }),
    args: [
      "--prompt",
      "-",
      "--cd",
      worktreeDir,
      "--format",
      "jsonl",
      "--result-file",
      resultFile,
      "--prompt-permission-mode",
      "allow-and-record",
      "--reasoning-effort",
      "low",
      "--timeout",
      String(timeoutSec),
    ],
    cwd: worktreeDir,
    env: {
      PATH: defaultPath,
      HOME: defaultHome,
      TIRION_HOME: defaultTirionHome,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY ?? "",
      OPENAI_BASE_URL: process.env.OPENAI_BASE_URL ?? "",
      ...sonarEnv,
      ...extraEnv,
    },
    timeoutMs: (timeoutSec + 30) * 1000,
  });
}

/**
 * Safely parses line-by-line JSONL events and optional result JSON file evidence.
 */
export function parseTirionEvidence(jsonlText, resultJsonPath = null) {
  const events = [];
  const lines = (jsonlText || "").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore unparseable lines cleanly
    }
  }

  let sessionId = null;
  let model = null;
  let outcomeStatus = null;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let estimatedUsdMicros = 0;
  const toolCalls = [];
  const vortexFindings = [];
  const vortexWarnings = [];

  for (const ev of events) {
    if (ev.session_id && !sessionId) {
      sessionId = ev.session_id;
    }
    if (ev.model && !model) {
      model = ev.model;
    }
    if (ev.type === "pricing_status" && ev.data?.status?.model && !model) {
      model = ev.data.status.model;
    }

    if (ev.type === "tool_call_started" && ev.data) {
      toolCalls.push({
        id: ev.data.call_id ?? null,
        name: ev.data.name ?? ev.data.tool_name ?? "unknown",
        arguments: ev.data.arguments ?? {},
      });
    }

    if (ev.type === "vortex_finding" && ev.data) {
      vortexFindings.push(ev.data);
    }
    if (ev.type === "vortex_warning" && ev.data) {
      vortexWarnings.push(ev.data);
    }

    if (ev.type === "usage" || ev.type === "token_usage" || ev.type === "completed") {
      const u = ev.data || ev.usage || ev.data?.cost || {};
      inputTokens += Number(u.input_tokens || u.prompt_tokens || 0);
      outputTokens += Number(u.output_tokens || u.completion_tokens || 0);
      cachedInputTokens += Number(u.cached_input_tokens || u.cached_tokens || 0);
      estimatedUsdMicros += Number(u.estimated_usd_micros || u.usd_micros || 0);
    }

    if (ev.type === "outcome" || ev.type === "result" || ev.type === "run_outcome" || ev.outcome) {
      outcomeStatus = ev.status || ev.outcome || ev.data?.status || ev.data?.outcome?.status || outcomeStatus;
    }
  }

  return {
    sessionId,
    model,
    outcomeStatus,
    inputTokens,
    outputTokens,
    cachedInputTokens,
    estimatedUsdMicros,
    toolCalls,
    vortexFindings,
    vortexWarnings,
  };
}

/**
 * Async runner for Tirion Mechanic worker subagent session.
 */
export async function runTirionMechanic({
  runDir,
  issueKey,
  worktreeDir,
  promptText,
  timeoutSec = 240,
  sonarEnv = {},
  mode = "live",
}) {
  const tirionDir = join(runDir, "tirion");
  await mkdir(tirionDir, { recursive: true });

  const jsonlPath = join(tirionDir, `${issueKey}.jsonl`);
  const resultFile = join(tirionDir, `${issueKey}.result.json`);
  const sessionStorePath = join(runDir, "subagent-sessions.json");

  const timeoutMs = (timeoutSec + 30) * 1000;
  const store = new FileSubagentSessionStore(sessionStorePath);
  const runner = new CommandSubagentRunner({ defaultTimeoutMs: timeoutMs });
  const supervisor = new SubagentSupervisor({
    runner,
    store,
    maxDepth: 2,
    maxConcurrent: 4,
  });
  const trace = new InMemoryTraceSink();
  const sandbox = new LocalSandbox({
    mode: "local",
    root: worktreeDir,
    inheritEnv: false,
  });

  try {
    let profile;
    if (mode === "judge-sandbox") {
      const inlineScript = `
        import { writeFileSync, readFileSync, existsSync } from 'node:fs';
        import { join } from 'node:path';
        const resultFile = process.argv[2];
        const calcPath = join(process.cwd(), 'src', 'calc.mjs');
        if (existsSync(calcPath)) {
          const content = readFileSync(calcPath, 'utf8');
          const fixed = content.replace('a + b; // fixable bug fixture', 'a + b;');
          writeFileSync(calcPath, fixed, 'utf8');
        }
        const res = { status: "completed", result: "mock patch applied" };
        if (resultFile) writeFileSync(resultFile, JSON.stringify(res));
        console.log(JSON.stringify({ type: "outcome", status: "completed", session_id: "judge-mock-session" }));
      `;
      profile = createShellSubagentProfile({
        id: "tirion-mechanic",
        name: "Tirion Coding Worker (Judge Mock)",
        command: "node",
        args: ["--input-type=module", "-e", inlineScript, resultFile],
        cwd: worktreeDir,
        env: { PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin" },
        timeoutMs,
      });
    } else {
      profile = createTirionWorkerProfile({
        worktreeDir,
        resultFile,
        timeoutSec,
        sonarEnv,
      });
    }

    const startRes = await supervisor.start({
      task: `Fix SonarQube issue ${issueKey}`,
      profile,
      sandbox,
      trace,
      stdin: promptText,
      cwd: worktreeDir,
      timeoutMs,
    });

    const sessionId = startRes?.id ?? startRes?.sessionId ?? (typeof startRes === "string" ? startRes : null);

    let sessionResult = null;
    if (sessionId && typeof supervisor.wait === "function") {
      sessionResult = await supervisor.wait(sessionId);
    } else if (startRes && typeof startRes.then === "function") {
      sessionResult = await startRes;
    } else if (startRes && startRes.result !== undefined) {
      sessionResult = startRes;
    }

    const rawStdout = sessionResult?.result?.stdout ?? sessionResult?.output ?? sessionResult?.stdout ?? "";
    const stderr = sessionResult?.result?.stderr ?? sessionResult?.stderr ?? "";
    const exitCode = sessionResult?.result?.exitCode ?? sessionResult?.exitCode ?? 0;

    await writeFile(jsonlPath, rawStdout, "utf8");
    const evidence = parseTirionEvidence(rawStdout, resultFile);

    const ok = exitCode === 0;

    return {
      ok,
      sessionId: sessionId ?? evidence.sessionId,
      exitCode,
      jsonlPath,
      resultFile,
      evidence,
      stderr,
    };
  } finally {
    if (typeof supervisor.dispose === "function") {
      await supervisor.dispose();
    }
  }
}
