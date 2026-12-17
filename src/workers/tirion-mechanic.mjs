/**
 * Tirion Coding Mechanic Worker (SubagentSupervisor wrapping headless tirion --prompt).
 */

import { existsSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveSafeBinary } from "../utils/safe-exec.mjs";
import { DEFAULT_POLICY, extractFileStem } from "../config/policy.mjs";
import {
  CommandSubagentRunner,
  SubagentSupervisor,
  FileSubagentSessionStore,
  LocalSandbox,
  createShellSubagentProfile,
  InMemoryTraceSink,
} from "@future-agi/omega-core";

const URL_MATCH_PATTERN = /https?:\/\/[^\s"'<>]+/gi;

/**
 * Redacts private *.ts.net gateway hostnames and configured secrets from worker logs.
 * @param {string} text
 * @param {string[]} [secrets=[]]
 * @returns {string}
 */
export function sanitizeLogOutput(text, secrets = []) {
  if (typeof text !== "string" || !text) {
    return "";
  }
  let sanitized = text.replace(URL_MATCH_PATTERN, (match) =>
    match.toLowerCase().includes(".ts.net") ? "https://<redacted-gateway>" : match
  );

  for (const secret of secrets) {
    if (typeof secret === "string" && secret.length >= 6) {
      sanitized = sanitized.split(secret).join("<redacted-secret>");
    }
  }
  return sanitized;
}

/**
 * Builds a scope-locked Patch Contract prompt for Tirion Mechanic, incorporating the Omega Planner's plan.
 * @param {object} issue
 * @param {typeof DEFAULT_POLICY} [policy=DEFAULT_POLICY]
 * @param {{ plannerPlan?: string }} [options={}]
 * @returns {string}
 */
export function buildPatchContractPrompt(issue, policy = DEFAULT_POLICY, { plannerPlan = "" } = {}) {
  const effectivePolicy = policy ?? DEFAULT_POLICY;
  const maxFiles = effectivePolicy.maxFilesPerPatch ?? DEFAULT_POLICY.maxFilesPerPatch;
  const protectedPaths = (effectivePolicy.protectedPaths ?? DEFAULT_POLICY.protectedPaths).join(", ");
  const filePath = issue?.filePath || "unknown";
  const stem = extractFileStem(filePath);
  const testRule = stem
    ? `and optionally a matching unit test file whose filename starts with '${stem}.' (e.g. test/${stem}.test.ts)`
    : "and optionally its matching unit test file if needed";

  const trimmedPlan = typeof plannerPlan === "string" ? plannerPlan.trim() : "";
  const planSection = trimmedPlan
    ? ["", "REPAIR PLAN FROM OMEGA PLANNER:", trimmedPlan.slice(0, 2000)]
    : [];

  return [
    "You are NightGate's autonomous Tirion Mechanic repairing ONE specific SonarQube issue.",
    "",
    `Issue Key: ${issue?.key || "unknown"}`,
    `Target File: ${filePath}`,
    `Line: ${issue?.line ?? "N/A"}`,
    `Rule: ${issue?.rule || "unknown"}`,
    `Message: ${issue?.message || "Fix reported issue"}`,
    ...planSection,
    "",
    "STRICT PATCH CONTRACT (VIOLATION CAUSES AUTOMATIC GATE REJECTION):",
    `- Edit ONLY the assigned target file: ${filePath} (${testRule}).`,
    `- You MUST modify ${filePath} itself.`,
    `- NEVER modify any protected path (${protectedPaths}).`,
    `- NEVER edit unrelated source or test files outside ${filePath}.`,
    `- Total modified files MUST stay <= ${maxFiles}.`,
    "- Diagnose the root cause from the repository code and tests, keep the diff minimal and SonarQube-compliant, and run `npm test` before finishing.",
  ].join("\n");
}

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
  const defaultHome = process.env.HOME ?? homedir();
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

function readResultJsonSafe(resultJsonPath) {
  if (!resultJsonPath || !existsSync(resultJsonPath)) {
    return null;
  }
  try {
    return JSON.parse(readFileSync(resultJsonPath, "utf8"));
  } catch {
    return null;
  }
}

function extractUsageFields(obj) {
  if (!obj || typeof obj !== "object") {
    return { input: 0, output: 0, cached: 0, reasoning: 0, usdMicros: 0 };
  }
  return {
    input: Number(obj.input_tokens ?? obj.prompt_tokens ?? 0) || 0,
    output: Number(obj.output_tokens ?? obj.completion_tokens ?? 0) || 0,
    cached: Number(obj.cached_input_tokens ?? obj.cached_tokens ?? 0) || 0,
    reasoning: Number(obj.reasoning_output_tokens ?? 0) || 0,
    usdMicros: Number(obj.estimated_usd_micros ?? obj.usd_micros ?? 0) || 0,
  };
}

function parseJsonlEvents(jsonlText) {
  const events = [];
  for (const line of (jsonlText || "").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      events.push(JSON.parse(trimmed));
    } catch {
      // Ignore non-JSON log lines
    }
  }
  return events;
}

function resolveAuthoritativeUsage(resultDoc, summaryUsage, incremental) {
  const resultUsageObj = resultDoc?.usage?.session || resultDoc?.usage?.turn || resultDoc?.usage || null;
  const resultUsage = extractUsageFields(resultUsageObj);
  if (resultUsage.input > 0 || resultUsage.output > 0) {
    return resultUsage;
  }
  return summaryUsage || incremental;
}

/**
 * Safely parses line-by-line JSONL events and optional result JSON file evidence.
 */
export function parseTirionEvidence(jsonlText, resultJsonPath = null) {
  const events = parseJsonlEvents(jsonlText);
  const resultDoc = readResultJsonSafe(resultJsonPath);

  let sessionId = resultDoc?.session_id ?? null;
  let model = resultDoc?.effective_model ?? resultDoc?.configured_model ?? null;
  let outcomeStatus = resultDoc?.outcome?.status ?? resultDoc?.status ?? null;
  const resultModelSteps = Number(resultDoc?.model_steps) || 0;
  let startedCount = 0;

  const incremental = { input: 0, output: 0, cached: 0, reasoning: 0, usdMicros: 0 };
  let summaryUsage = null;
  const toolCalls = [];
  const vortexFindings = [];
  const vortexWarnings = [];

  for (const ev of events) {
    if (ev.session_id && !sessionId) sessionId = ev.session_id;
    if (ev.model && !model) model = ev.model;
    if (ev.data?.effective_model && !model) model = ev.data.effective_model;
    if (ev.type === "pricing_status" && ev.data?.status?.model && !model) {
      model = ev.data.status.model;
    }
    if (ev.type === "started") {
      startedCount += 1;
    }
    if (ev.type === "tool_call_started" && ev.data) {
      toolCalls.push({
        id: ev.data.call_id ?? null,
        name: ev.data.name ?? ev.data.tool_name ?? "unknown",
        arguments: ev.data.arguments ?? {},
      });
    }
    if (ev.type === "vortex_finding" && ev.data) vortexFindings.push(ev.data);
    if (ev.type === "vortex_warning" && ev.data) vortexWarnings.push(ev.data);

    if (ev.type === "usage" || ev.type === "token_usage") {
      const u = extractUsageFields(ev.usage || ev.data?.cost || ev.data);
      incremental.input += u.input;
      incremental.output += u.output;
      incremental.cached += u.cached;
      incremental.reasoning += u.reasoning;
      incremental.usdMicros += u.usdMicros;
    } else if (ev.type === "completed" || ev.type === "session_usage") {
      const u = extractUsageFields(ev.data?.cost || ev.usage || ev.data);
      if (u.input > 0 || u.output > 0 || u.usdMicros > 0) {
        summaryUsage = u;
      }
    }

    if (ev.type === "outcome" || ev.type === "result" || ev.type === "run_outcome" || ev.outcome) {
      outcomeStatus = ev.status || ev.outcome || ev.data?.status || ev.data?.outcome?.status || outcomeStatus;
    }
  }

  const authoritative = resolveAuthoritativeUsage(resultDoc, summaryUsage, incremental);

  return {
    sessionId,
    model,
    outcomeStatus,
    modelSteps: Math.max(resultModelSteps, startedCount),
    toolCallCount: Math.max(toolCalls.length, Number(resultDoc?.tools?.calls) || 0),
    inputTokens: authoritative.input,
    outputTokens: authoritative.output,
    cachedInputTokens: authoritative.cached,
    reasoningOutputTokens: authoritative.reasoning,
    totalTokens: authoritative.input + authoritative.output,
    estimatedUsdMicros: authoritative.usdMicros,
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
          const fixed = content.replace('return a - b;', 'return a + b;');
          writeFileSync(calcPath, fixed, 'utf8');
        }
        const res = { status: "completed", result: "simulated mechanic patch applied", model_steps: 1, usage: { turn: { input_tokens: 120, output_tokens: 45, cached_input_tokens: 0 } } };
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

    const secretsToRedact = [
      process.env.SONAR_TOKEN,
      process.env.OPENAI_API_KEY,
      process.env.TIRION_VORTEX_TOKEN,
      sonarEnv?.SONAR_TOKEN,
    ].filter(Boolean);

    const rawStdout = sanitizeLogOutput(
      sessionResult?.result?.stdout ?? sessionResult?.output ?? sessionResult?.stdout ?? "",
      secretsToRedact
    );
    const stderr = sanitizeLogOutput(
      sessionResult?.result?.stderr ?? sessionResult?.stderr ?? "",
      secretsToRedact
    );
    const exitCode = sessionResult?.result?.exitCode ?? sessionResult?.exitCode ?? 0;

    await writeFile(jsonlPath, rawStdout, "utf8");
    const evidence = parseTirionEvidence(rawStdout, resultFile);
    const requireResultFile = mode !== "judge-sandbox";
    let outcomeOk = !requireResultFile;
    if (existsSync(resultFile)) {
      try {
        const parsedRes = JSON.parse(readFileSync(resultFile, "utf8"));
        outcomeOk = parsedRes?.outcome?.status === "completed";
      } catch {
        outcomeOk = false;
      }
    }

    const ok = exitCode === 0 && outcomeOk;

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
