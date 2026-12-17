/**
 * NightGate Morning Report Generator (Evidence-Driven Handover).
 */

import { existsSync, readFileSync, writeFileSync, readdirSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { loadEnvIfPresent } from "../config/env.mjs";
import { verifyLedgerFile } from "../gate/sonar-gatekeeper.mjs";
import { parseTirionEvidence } from "../workers/tirion-mechanic.mjs";
import { validateRunDir, resolveSafePath } from "../utils/safe-exec.mjs";

/**
 * Escapes characters for HTML output.
 * @param {string} str
 * @returns {string}
 */
export function escapeHtml(str) {
  if (typeof str !== "string") return "";
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function readJsonlFile(filePath) {
  if (!existsSync(filePath)) return [];
  try {
    const content = readFileSync(filePath, "utf8");
    const items = [];
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        items.push(JSON.parse(trimmed));
      } catch {
        items.push({ event: "malformed_jsonl_line", raw: trimmed });
      }
    }
    return items;
  } catch {
    return [];
  }
}

/**
 * Determines whether a promotion ledger entry represents a promoted decision.
 */
export function isPromotedLedgerEntry(entry) {
  const decisionVal = entry?.decision?.decision ?? entry?.decision?.outcome ?? entry?.outcome;
  return decisionVal === "promote" || decisionVal === "PROMOTED";
}

function formatEntryMetadata(entry, prStates = {}) {
  const meta = entry?.decision?.metadata || entry?.metadata || {};
  const issueKey = entry?.decision?.subject?.id || entry?.subject?.id || meta.issueKey || "Unknown";
  const branchRef = entry?.decision?.subject?.ref || entry?.subject?.ref || meta.branchName || "Unknown";
  const filePath = meta.filePath || null;
  const prNumber = meta.prNumber ?? null;
  const prUrl = meta.prUrl ?? null;
  const soakPassed = typeof meta.soakPassed === "number" ? meta.soakPassed : null;
  const soakTotal = typeof meta.soakTotal === "number" ? meta.soakTotal : null;
  const gateStatus = meta.gateStatus || "UNKNOWN";
  const verifiedCommitSha = meta.verifiedCommitSha || null;
  const diffSha256 = meta.diffSha256 || null;
  const seq = entry?.seq ?? null;
  const hash = entry?.hash ?? null;

  const isSimulated = !prUrl || meta.ceTaskId === "judge-sandbox-ce";
  let prStatus = isSimulated ? "SIMULATED" : "UNKNOWN";
  if (prNumber && prStates[String(prNumber)]) {
    prStatus = prStates[String(prNumber)];
  } else if (meta.prState) {
    prStatus = meta.prState;
  }

  const receipts = entry?.decision?.groundTruthReceipts || [];
  const failedSummaries = [];
  for (const r of receipts) {
    for (const c of r?.checks || []) {
      if (c?.status === "failed" && c?.summary) {
        failedSummaries.push(c.summary);
      }
    }
  }
  const detailReason =
    failedSummaries.length > 0
      ? failedSummaries.join("; ")
      : meta.policyReason || entry?.decision?.reason || entry?.summary || "Failed quality gate or policy constraint";

  return {
    issueKey,
    filePath,
    branchRef,
    prNumber,
    prUrl,
    prStatus,
    isSimulated,
    soakPassed,
    soakTotal,
    gateStatus,
    verifiedCommitSha,
    diffSha256,
    seq,
    hash,
    detailReason,
  };
}

/**
 * Aggregates real Tirion worker telemetry across all sessions in tirionDir.
 */
export function collectTirionStats(tirionDir) {
  const stats = {
    sessions: 0,
    modelSteps: 0,
    toolCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
  };

  if (!existsSync(tirionDir)) {
    return stats;
  }

  try {
    const files = readdirSync(tirionDir);
    const jsonlFiles = files.filter((f) => f.endsWith(".jsonl"));

    for (const file of jsonlFiles) {
      stats.sessions += 1;
      const jsonlPath = resolveSafePath(tirionDir, file);
      const baseName = file.slice(0, -".jsonl".length);
      const resultFileName = `${baseName}.result.json`;
      const resultPath = files.includes(resultFileName) ? resolveSafePath(tirionDir, resultFileName) : null;

      const rawJsonl = readFileSync(jsonlPath, "utf8");
      const ev = parseTirionEvidence(rawJsonl, resultPath);

      stats.modelSteps += ev.modelSteps;
      stats.toolCalls += ev.toolCallCount;
      stats.inputTokens += ev.inputTokens;
      stats.outputTokens += ev.outputTokens;
      stats.cachedInputTokens += ev.cachedInputTokens;
      stats.totalTokens += ev.totalTokens;
    }
  } catch {
    // Ignore directory read issues
  }

  return stats;
}

function summarizeBaselineSoaks(shiftLogs) {
  const baselineEvents = shiftLogs.filter(
    (l) => l.event === "soak_result" && (l.baseline === true || !l.issueKey) && l.soakResult
  );

  let passedRuns = 0;
  let totalRuns = 0;
  const failedCycles = [];

  for (const ev of baselineEvents) {
    const sr = ev.soakResult;
    const p = Number(sr.passed ?? 0);
    const t = Number(sr.total ?? 0);
    passedRuns += p;
    totalRuns += t;
    if (!sr.ok || p < t) {
      const failedRun = (sr.results || []).find((r) => !r.ok);
      failedCycles.push({
        cycleId: ev.cycleId || "unknown",
        passed: p,
        total: t,
        ref: ev.ref || "unknown",
        commitSha: ev.commitSha || null,
        errorTail: (failedRun?.outputTail || "").trim().slice(-200),
      });
    }
  }

  return {
    cyclesChecked: baselineEvents.length,
    failedCyclesCount: failedCycles.length,
    passedRuns,
    totalRuns,
    failedCycles,
  };
}

function resolveMainQualityGate(shiftLogs, shiftMeta) {
  const checkedEvents = shiftLogs.filter((l) => l.event === "main_quality_gate_checked");
  const gateErrorEvents = shiftLogs.filter(
    (l) =>
      l.event === "main_quality_gate_error" ||
      (l.event === "sonar_query_failed" && (l.stage === "main_quality_gate" || l.mainGate === true))
  );
  const latestErr = gateErrorEvents.length > 0 ? gateErrorEvents[gateErrorEvents.length - 1] : null;

  let base = { status: "UNKNOWN", checkedAt: null, projectKey: null, latestCheckFailed: false };
  if (checkedEvents.length > 0) {
    const latest = checkedEvents[checkedEvents.length - 1];
    base = {
      status: latest.status || "UNKNOWN",
      checkedAt: latest.checkedAt || latest.ts || null,
      projectKey: latest.projectKey || null,
      latestCheckFailed: false,
    };
  } else if (shiftMeta?.mainQualityGate?.status) {
    base = {
      status: shiftMeta.mainQualityGate.status,
      checkedAt: shiftMeta.mainQualityGate.checkedAt || null,
      projectKey: shiftMeta.mainQualityGate.projectKey || null,
      latestCheckFailed: false,
    };
  }

  if (latestErr && (!base.checkedAt || (latestErr.ts && latestErr.ts > base.checkedAt))) {
    base.latestCheckFailed = true;
    base.latestError = latestErr.error || "Latest main gate query failed";
  }
  return base;
}

function computeTimingBreakdown(shiftLogs, durationMs) {
  const completedEvents = shiftLogs.filter((l) => l.event === "cycle_completed" && typeof l.activeMs === "number");
  if (completedEvents.length > 0) {
    const activeMs = completedEvents.reduce((acc, ev) => acc + Math.max(0, Number(ev.activeMs) || 0), 0);
    const pollingWaitMs = Math.max(0, durationMs - activeMs);
    return { activeMs, pollingWaitMs, source: "cycle_completed" };
  }

  let activeMs = 0;
  let currentStart = null;
  let currentLast = null;
  for (const ev of shiftLogs) {
    const ts = ev.ts ? new Date(ev.ts).getTime() : Number.NaN;
    if (!Number.isFinite(ts)) continue;
    if (ev.event === "cycle_started") {
      if (currentStart !== null && currentLast !== null) {
        activeMs += Math.max(0, currentLast - currentStart);
      }
      currentStart = ts;
      currentLast = ts;
    } else if (currentStart !== null) {
      currentLast = ts;
    }
  }
  if (currentStart !== null && currentLast !== null) {
    activeMs += Math.max(0, currentLast - currentStart);
  }
  const boundedActive = Math.min(durationMs, activeMs);
  return {
    activeMs: boundedActive,
    pollingWaitMs: Math.max(0, durationMs - boundedActive),
    source: "timestamp_estimate",
  };
}

function formatDurationHuman(ms) {
  const totalSec = Math.round(Math.max(0, ms) / 1000);
  const hours = Math.floor(totalSec / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  if (hours > 0) return `${hours}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

function formatSoakCell(item) {
  if (item.soakPassed === null || item.soakTotal === null) {
    return "N/A";
  }
  return `${item.soakPassed}/${item.soakTotal}`;
}

function renderMarkdownPrCell(item) {
  if (item.prUrl && item.prNumber) {
    return `[#${item.prNumber}](${item.prUrl})`;
  }
  if (item.prUrl) {
    return `[PR](${item.prUrl})`;
  }
  return "—";
}

function renderHtmlPrCell(item) {
  if (item.prUrl && item.prNumber) {
    return `<a href="${escapeHtml(item.prUrl)}" style="color:#58a6ff">#${escapeHtml(String(item.prNumber))}</a>`;
  }
  if (item.prUrl) {
    return `<a href="${escapeHtml(item.prUrl)}" style="color:#58a6ff">PR</a>`;
  }
  return "—";
}

function buildMorningActionItems({ ledgerValid = true, mainGate = null, baselineSoak, rejectedItems, promotedItems, suppressedItems, sonarErrors }) {
  const actions = [];

  if (!ledgerValid) {
    actions.push({
      priority: "P0",
      title: "HALT MERGES — Promotion Ledger integrity check FAILED",
      detail: "promotions.jsonl hash chain is INVALID. Do not merge any PR until the ledger tampering or corruption is investigated.",
    });
  }

  if (baselineSoak.failedCyclesCount > 0) {
    const cyclesList = baselineSoak.failedCycles.map((c) => `${c.cycleId} (${c.passed}/${c.total})`).join(", ");
    actions.push({
      priority: "P0",
      title: `Investigate ${baselineSoak.failedCyclesCount}/${baselineSoak.cyclesChecked} baseline soak failure(s)`,
      detail: `Baseline soak passed ${baselineSoak.passedRuns}/${baselineSoak.totalRuns} runs. Failing cycles: ${cyclesList}.`,
    });
  }

  for (const item of rejectedItems) {
    actions.push({
      priority: "P1",
      title: `Review quarantined issue ${item.issueKey}${item.filePath ? ` (${item.filePath})` : ""}`,
      detail: item.detailReason,
    });
  }

  if (mainGate?.latestCheckFailed) {
    actions.push({
      priority: "P1",
      title: "Latest Main Branch Quality Gate check FAILED (stale status)",
      detail: `${mainGate.latestError || "Main gate query failed"} — last known gate was ${mainGate.status}.`,
    });
  }

  if (sonarErrors.length > 0) {
    actions.push({
      priority: "P1",
      title: `Check ${sonarErrors.length} SonarCloud API query error(s)`,
      detail: sonarErrors[sonarErrors.length - 1].error || "Sonar query failed during shift",
    });
  }

  const realOpenPromoted = promotedItems.filter((p) => !p.isSimulated && p.prStatus === "OPEN");
  const realUnknownPromoted = promotedItems.filter((p) => !p.isSimulated && p.prStatus === "UNKNOWN");
  if (ledgerValid && realOpenPromoted.length > 0) {
    const prList = realOpenPromoted.map((p) => (p.prNumber ? `#${p.prNumber}` : p.issueKey)).join(", ");
    actions.push({
      priority: "P2",
      title: `Review & merge ${realOpenPromoted.length} verified OPEN PR(s): ${prList}`,
      detail: "Each PR passed local 3x test soak, patch scope guard, and SonarCloud PR Quality Gate.",
    });
  }
  if (ledgerValid && realUnknownPromoted.length > 0) {
    const unkList = realUnknownPromoted.map((p) => (p.prNumber ? `#${p.prNumber}` : p.issueKey)).join(", ");
    actions.push({
      priority: "P2",
      title: `Confirm live GitHub status of ${realUnknownPromoted.length} promoted PR(s): ${unkList}`,
      detail: "Live PR status was not recorded in this report snapshot; verify each PR is still OPEN before merging.",
    });
  }
  if (ledgerValid && realOpenPromoted.length === 0 && realUnknownPromoted.length === 0 && promotedItems.some((p) => p.isSimulated)) {
    const simCount = promotedItems.filter((p) => p.isSimulated).length;
    actions.push({
      priority: "INFO",
      title: `Sandbox / simulated run recorded (${simCount} simulated promotion(s))`,
      detail: "No live GitHub PRs were created in this sandbox run; nothing to merge.",
    });
  }

  if (suppressedItems.length > 0) {
    actions.push({
      priority: "P3",
      title: `Verify ${suppressedItems.length} suppressed same-file issue(s) after merge`,
      detail: "NightGate avoided opening duplicate PRs for files that already had an open PR in this shift.",
    });
  }

  if (actions.length === 0) {
    actions.push({
      priority: "INFO",
      title: "No blocking incidents recorded",
      detail: "All recorded checks completed without escalations or baseline failures.",
    });
  }

  return actions;
}

function gateCssClass(status) {
  if (status === "OK" || status === "PASSED") return "text-green";
  if (status === "ERROR" || status === "FAILED") return "text-red";
  return "text-amber";
}

function gateIcon(status) {
  if (status === "OK" || status === "PASSED") return "✅";
  if (status === "ERROR" || status === "FAILED") return "❌";
  return "⚠️";
}

/**
 * Generates evidence-driven Morning Report (MD, HTML, Slack payload).
 */
export function generateMorningReport({ runDir, shiftMeta = {} }) {
  const safeRunDir = validateRunDir(runDir);
  if (!existsSync(safeRunDir)) {
    mkdirSync(safeRunDir, { recursive: true });
  }

  const shiftLogs = readJsonlFile(resolveSafePath(safeRunDir, "shift.jsonl"));
  const checkpointLogs = readJsonlFile(resolveSafePath(safeRunDir, "checkpoints.jsonl"));
  const effectLogs = readJsonlFile(resolveSafePath(safeRunDir, "effects.jsonl"));

  const ledgerPath = resolveSafePath(safeRunDir, "promotions.jsonl");
  const ledgerReport = verifyLedgerFile(ledgerPath);

  let shiftStart = shiftMeta.startedAt || null;
  let shiftEnd = shiftMeta.endedAt || null;
  for (const log of shiftLogs) {
    if (log.ts) {
      if (!shiftStart || log.ts < shiftStart) shiftStart = log.ts;
      if (!shiftEnd || log.ts > shiftEnd) shiftEnd = log.ts;
    }
  }

  const hasTimeEvidence = Boolean(shiftStart && shiftEnd);
  const startTime = shiftStart ? new Date(shiftStart) : null;
  const endTime = shiftEnd ? new Date(shiftEnd) : null;
  const durationMs = hasTimeEvidence ? Math.max(0, endTime.getTime() - startTime.getTime()) : 0;
  const durationHours = (durationMs / (1000 * 60 * 60)).toFixed(2);

  const completedCycleEvents = shiftLogs.filter((l) => l.event === "cycle_completed").length;
  const completedEpochsCount = Array.isArray(shiftMeta.completedEpochs) ? shiftMeta.completedEpochs.length : 0;
  const completedCycles = Math.max(completedCycleEvents, completedEpochsCount);
  const shiftStartedEvent = shiftLogs.find((l) => l.event === "shift_started");
  const plannedCycles = Number(shiftMeta.cyclesCount || shiftStartedEvent?.cyclesCount || completedCycles || 0);

  const mainGate = resolveMainQualityGate(shiftLogs, shiftMeta);
  const baselineSoak = summarizeBaselineSoaks(shiftLogs);
  const timing = computeTimingBreakdown(shiftLogs, durationMs);
  const activePct = durationMs > 0 ? ((timing.activeMs / durationMs) * 100).toFixed(1) : "0.0";
  const waitPct = durationMs > 0 ? ((timing.pollingWaitMs / durationMs) * 100).toFixed(1) : "0.0";

  const prStates = shiftMeta.prStates || {};
  const promotedItems = ledgerReport.entries.filter(isPromotedLedgerEntry).map((e) => formatEntryMetadata(e, prStates));
  const rejectedItems = ledgerReport.entries.filter((e) => !isPromotedLedgerEntry(e)).map((e) => formatEntryMetadata(e, prStates));
  const suppressedItems = shiftLogs.filter((l) => l.event === "issue_suppressed_duplicate_file");
  const sonarErrors = shiftLogs.filter((l) => l.event === "sonar_query_failed");
  const interruptedCount = shiftLogs.filter((l) => l.event === "shift_interrupted").length;
  const resumedCount = shiftLogs.filter((l) => l.event === "resumed_from_checkpoint").length;

  const tirionStats = collectTirionStats(resolveSafePath(safeRunDir, "tirion"));
  const latestHash = ledgerReport.entries[ledgerReport.entries.length - 1]?.hash || "N/A";
  const actionItems = buildMorningActionItems({
    ledgerValid: ledgerReport.valid,
    mainGate,
    baselineSoak,
    rejectedItems,
    promotedItems,
    suppressedItems,
    sonarErrors,
  });

  const periodLine = hasTimeEvidence
    ? `${startTime.toISOString()} to ${endTime.toISOString()} (${durationHours} hrs)`
    : "UNKNOWN (no shift timestamps recorded)";
  const cyclesLabel = plannedCycles > 0 ? `${completedCycles} / ${plannedCycles}` : `${completedCycles}`;
  const baselineIcon = baselineSoak.cyclesChecked === 0 ? "⚪" : (baselineSoak.failedCyclesCount > 0 ? "❌" : "✅");
  const baselineLabel = baselineSoak.cyclesChecked === 0
    ? "NOT EXECUTED (no idle baseline soak cycles recorded)"
    : `${baselineSoak.passedRuns}/${baselineSoak.totalRuns} runs passed across ${baselineSoak.cyclesChecked} cycle(s) (${baselineSoak.failedCyclesCount} failing cycle(s))`;
  const mainGateSuffix = mainGate.latestCheckFailed
    ? ` (last known: ${mainGate.checkedAt || "unknown"}; LATEST CHECK FAILED: ${mainGate.latestError})`
    : (mainGate.checkedAt ? ` (checked ${mainGate.checkedAt})` : " (not recorded in this run)");

  const mdContent = [
    "# 🌅 NightGate Morning Handover Report",
    "",
    `**Shift Period:** ${periodLine}  `,
    `**Shift Run Directory:** \`${safeRunDir}\`  `,
    `**Cycles Completed:** ${cyclesLabel}  `,
    `**Time Accounting:** ${formatDurationHuman(timing.activeMs)} active work (${activePct}%) · ${formatDurationHuman(timing.pollingWaitMs)} scheduled polling wait (${waitPct}%)  `,
    `**Process Continuity:** ${interruptedCount} interruption(s), ${resumedCount} checkpoint resume(s)`,
    "",
    "---",
    "",
    "## 🎯 First Thing to Handle This Morning",
    ...actionItems.map((a) => `- **[${a.priority}] ${a.title}** — ${a.detail}`),
    "",
    "---",
    "",
    "## ☕ Evidence Summary",
    `- **Main Branch Quality Gate (recorded):** ${gateIcon(mainGate.status)} **${mainGate.status}**${mainGateSuffix}`,
    `- **Promoted PRs:** **${promotedItems.length}** (${promotedItems.filter((p) => p.prStatus === "MERGED").length} merged / ${promotedItems.filter((p) => p.prStatus !== "MERGED").length} open, simulated, or unverified)`,
    `- **Quarantined / Blocked Issues:** **${rejectedItems.length}**`,
    `- **Suppressed Duplicate-File Issues:** **${suppressedItems.length}**`,
    `- **Baseline Soak Health:** ${baselineIcon} ${baselineLabel}`,
    `- **Promotion Ledger Hash Chain:** ${ledgerReport.valid ? "✅ VALID" : "❌ INVALID"} (${ledgerReport.entryCount} entries)`,
    "",
    "---",
    "",
    "## 🚨 Quarantined & Blocked Items (Needs Human Review)",
    ...(rejectedItems.length === 0
      ? ["*No policy blocks or verification rejections recorded during this shift.*"]
      : rejectedItems.map(
          (item) =>
            `- **Issue \`${item.issueKey}\`**${item.filePath ? ` (\`${item.filePath}\`)` : ""}: ${item.detailReason} — Ledger seq \`${item.seq ?? "N/A"}\``
        )),
    "",
    "---",
    "",
    "## 🧪 Baseline Health & Flake Telemetry",
    ...(baselineSoak.failedCyclesCount === 0
      ? [`- ${baselineLabel}`]
      : [
          `- **FAILED:** ${baselineLabel}`,
          ...baselineSoak.failedCycles.map(
            (c) =>
              `- **${c.cycleId}** (\`${c.ref}\`${c.commitSha ? ` @ \`${c.commitSha.slice(0, 8)}\`` : ""}): ${c.passed}/${c.total} passed${c.errorTail ? ` — \`${c.errorTail.replaceAll("\n", " ")}\`` : ""}`
          ),
        ]),
    "",
    "---",
    "",
    "## ✅ Promoted Pull Requests",
    ...(promotedItems.length === 0
      ? ["*No PRs promoted during this shift.*"]
      : [
          "| Issue Key | File | PR | PR State | Soak | PR Gate | Commit | Ledger Seq |",
          "|---|---|---|---|---|---|---|---|",
          ...promotedItems.map(
            (item) =>
              `| \`${item.issueKey}\` | \`${item.filePath || "—"}\` | ${renderMarkdownPrCell(item)} | ${item.prStatus} | ${formatSoakCell(item)} | ${item.gateStatus} | \`${item.verifiedCommitSha ? item.verifiedCommitSha.slice(0, 8) : "N/A"}\` | \`${item.seq ?? "N/A"}\` |`
          ),
        ]),
    "",
    "---",
    "",
    "## 🔁 Suppressed Duplicate-File Issues",
    ...(suppressedItems.length === 0
      ? ["*No duplicate-file issues suppressed during this shift.*"]
      : suppressedItems.map(
          (s) =>
            `- **\`${s.issueKey}\`** on \`${s.filePath}\` — ${s.reason || "Covered by an open PR in this shift"}`
        )),
    "",
    "---",
    "",
    "## 🔌 Crash-Safety & Audit Receipt",
    `- **Atomic Checkpoints Recorded:** ${checkpointLogs.length}`,
    `- **Recorded Side Effects:** ${effectLogs.length} entries in \`effects.jsonl\``,
    `- **Tirion Mechanic Sessions:** ${tirionStats.sessions} session(s) (${tirionStats.modelSteps} model steps, ${tirionStats.toolCalls} tool calls, ${tirionStats.totalTokens.toLocaleString()} tokens — ${tirionStats.inputTokens.toLocaleString()} in / ${tirionStats.cachedInputTokens.toLocaleString()} cached / ${tirionStats.outputTokens.toLocaleString()} out)`,
    `- **Latest Ledger SHA-256 Hash:** \`${latestHash}\``,
  ].join("\n");

  writeFileSync(resolveSafePath(safeRunDir, "MORNING_REPORT.md"), mdContent, "utf8");

  const htmlContent = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>NightGate Morning Handover Report</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; background-color: #0d1117; color: #c9d1d9; margin: 0; padding: 24px; }
    h1, h2, h3 { color: #f0f6fc; }
    .container { max-width: 1140px; margin: 0 auto; }
    .kpi-grid { display: grid; grid-template-columns: repeat(5, 1fr); gap: 14px; margin-bottom: 22px; }
    .kpi-card { background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 14px; text-align: center; }
    .kpi-value { font-size: 24px; font-weight: 700; margin-top: 6px; }
    .text-green { color: #3fb950; }
    .text-red { color: #f85149; }
    .text-amber { color: #d29922; }
    .text-blue { color: #58a6ff; }
    .handover-box { background: #161b22; border-left: 4px solid #58a6ff; border-radius: 6px; padding: 16px 20px; margin-bottom: 22px; }
    .alert-card { background: #271010; border: 1px solid #f85149; border-radius: 6px; padding: 14px; margin-bottom: 12px; }
    .stats-bar { background: #161b22; border: 1px solid #30363d; border-radius: 6px; padding: 12px 16px; margin-bottom: 20px; font-size: 14px; }
    table { width: 100%; border-collapse: collapse; margin-top: 12px; margin-bottom: 24px; }
    th, td { border: 1px solid #30363d; padding: 10px; text-align: left; font-size: 14px; }
    th { background-color: #161b22; }
    .badge { display: inline-block; padding: 2px 8px; border-radius: 12px; font-size: 12px; font-weight: 600; }
    .badge-green { background: #238636; color: #fff; }
    .badge-red { background: #da3633; color: #fff; }
    .badge-amber { background: #9e6a03; color: #fff; }
  </style>
</head>
<body>
  <div class="container">
    <h1>🌅 NightGate Morning Handover Report</h1>
    <p>Run: <code>${escapeHtml(safeRunDir)}</code> &middot; Duration: <strong>${escapeHtml(durationHours)} hrs</strong> (${escapeHtml(formatDurationHuman(timing.activeMs))} active / ${escapeHtml(formatDurationHuman(timing.pollingWaitMs))} wait) &middot; Cycles: <strong>${escapeHtml(cyclesLabel)}</strong></p>

    <div class="handover-box">
      <h2 style="margin-top:0">🎯 First Thing to Handle This Morning</h2>
      <ul>
        ${actionItems
          .map(
            (a) =>
              `<li><strong>[${escapeHtml(a.priority)}] ${escapeHtml(a.title)}</strong> — ${escapeHtml(a.detail)}</li>`
          )
          .join("\n        ")}
      </ul>
    </div>

    <div class="kpi-grid">
      <div class="kpi-card">
        <div>Main Quality Gate</div>
        <div class="kpi-value ${mainGate.latestCheckFailed ? "text-red" : gateCssClass(mainGate.status)}">${escapeHtml(mainGate.latestCheckFailed ? `${mainGate.status} (STALE)` : mainGate.status)}</div>
      </div>
      <div class="kpi-card">
        <div>Promoted PRs</div>
        <div class="kpi-value text-green">${promotedItems.length}</div>
      </div>
      <div class="kpi-card">
        <div>Quarantined</div>
        <div class="kpi-value text-red">${rejectedItems.length}</div>
      </div>
      <div class="kpi-card">
        <div>Baseline Failures</div>
        <div class="kpi-value ${baselineSoak.cyclesChecked === 0 ? "text-amber" : (baselineSoak.failedCyclesCount > 0 ? "text-red" : "text-green")}">${baselineSoak.cyclesChecked === 0 ? "N/A" : `${baselineSoak.failedCyclesCount}/${baselineSoak.cyclesChecked}`}</div>
      </div>
      <div class="kpi-card">
        <div>Ledger Hash Chain</div>
        <div class="kpi-value ${ledgerReport.valid ? "text-blue" : "text-red"}">${ledgerReport.valid ? "VALID" : "INVALID"}</div>
      </div>
    </div>

    <div class="stats-bar">
      <strong>Tirion Telemetry:</strong> ${tirionStats.sessions} session(s) &middot; ${tirionStats.modelSteps} model steps &middot; ${tirionStats.toolCalls} tool calls &middot; ${tirionStats.totalTokens.toLocaleString()} tokens &middot; <strong>Suppressed duplicate-file issues:</strong> ${suppressedItems.length}
    </div>

    <h2>🚨 Quarantined & Blocked Items</h2>
    ${
      rejectedItems.length === 0
        ? "<p>No policy blocks or verification rejections recorded.</p>"
        : rejectedItems
            .map(
              (item) => `
      <div class="alert-card">
        <strong>Issue: ${escapeHtml(item.issueKey)}</strong>${item.filePath ? ` (<code>${escapeHtml(item.filePath)}</code>)` : ""}
        <p>${escapeHtml(item.detailReason)}</p>
      </div>`
            )
            .join("")
    }

    <h2>🧪 Baseline Soak Health</h2>
    <p>${escapeHtml(baselineLabel)}</p>
    ${
      baselineSoak.failedCyclesCount === 0
        ? ""
        : baselineSoak.failedCycles
            .map(
              (c) => `
      <div class="alert-card">
        <strong>Baseline failure in ${escapeHtml(c.cycleId)} (${c.passed}/${c.total} passed, ref: ${escapeHtml(c.ref)})</strong>
        <p><code>${escapeHtml(c.errorTail)}</code></p>
      </div>`
            )
            .join("")
    }

    <h2>✅ Promoted Pull Requests</h2>
    <table>
      <thead>
        <tr>
          <th>Issue Key</th>
          <th>File</th>
          <th>PR</th>
          <th>PR State</th>
          <th>Soak</th>
          <th>PR Gate</th>
          <th>Ledger Seq</th>
        </tr>
      </thead>
      <tbody>
        ${
          promotedItems.length === 0
            ? "<tr><td colspan='7'>No PRs promoted during this shift.</td></tr>"
            : promotedItems
                .map(
                  (item) => `
          <tr>
            <td><code>${escapeHtml(item.issueKey)}</code></td>
            <td><code>${escapeHtml(item.filePath || "—")}</code></td>
            <td>${renderHtmlPrCell(item)}</td>
            <td>${escapeHtml(item.prStatus)}</td>
            <td>${escapeHtml(formatSoakCell(item))}</td>
            <td>${escapeHtml(item.gateStatus)}</td>
            <td><code>${escapeHtml(String(item.seq ?? "N/A"))}</code></td>
          </tr>`
                )
                .join("")
        }
      </tbody>
    </table>
  </div>
</body>
</html>`;

  writeFileSync(resolveSafePath(safeRunDir, "morning-report.html"), htmlContent, "utf8");

  const slackPayload = {
    text: `🌅 *NightGate Morning Handover* (${durationHours} hrs · Main Gate: ${mainGate.latestCheckFailed ? `${mainGate.status} (LATEST CHECK FAILED)` : mainGate.status} · Baseline Failures: ${baselineSoak.failedCyclesCount}/${baselineSoak.cyclesChecked})`,
    blocks: [
      {
        type: "header",
        text: { type: "plain_text", text: "🌅 NightGate Morning Handover" },
      },
      {
        type: "section",
        fields: [
          { type: "mrkdwn", text: `*Main Quality Gate:*\n${gateIcon(mainGate.status)} ${mainGate.status}` },
          { type: "mrkdwn", text: `*Promoted PRs:* ${promotedItems.length}` },
          { type: "mrkdwn", text: `*Quarantined:* ${rejectedItems.length}` },
          { type: "mrkdwn", text: `*Baseline Failures:* ${baselineSoak.failedCyclesCount}/${baselineSoak.cyclesChecked}` },
          { type: "mrkdwn", text: `*Suppressed Duplicates:* ${suppressedItems.length}` },
          { type: "mrkdwn", text: `*Ledger Chain:* ${ledgerReport.valid ? "VALID" : "INVALID"}` },
        ],
      },
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*First Thing This Morning:*\n${actionItems.map((a) => `• [${a.priority}] ${a.title}`).join("\n")}`,
        },
      },
    ],
  };

  writeFileSync(resolveSafePath(safeRunDir, "morning-slack-payload.json"), JSON.stringify(slackPayload, null, 2), "utf8");

  return {
    mdContent,
    htmlContent,
    slackPayload,
    stats: {
      durationHours,
      completedCycles,
      plannedCycles,
      mainQualityGate: mainGate.status,
      promotedCount: promotedItems.length,
      rejectedCount: rejectedItems.length,
      suppressedCount: suppressedItems.length,
      baselineCyclesChecked: baselineSoak.cyclesChecked,
      baselineCyclesFailed: baselineSoak.failedCyclesCount,
      activeMs: timing.activeMs,
      pollingWaitMs: timing.pollingWaitMs,
      ledgerValid: ledgerReport.valid,
      tirionStats,
    },
  };
}

/**
 * Parses CLI args for morning-report.mjs.
 * Supports `--shift-id <id>`, positional `<id>`, and `--run-dir <path>`.
 * @param {string[]} [argv]
 */
export function parseReportCliArgs(argv = process.argv.slice(2)) {
  const parsed = { shiftId: null, runDir: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--shift-id" && argv[i + 1]) {
      parsed.shiftId = argv[++i];
    } else if (arg === "--run-dir" && argv[i + 1]) {
      parsed.runDir = argv[++i];
    } else if (!arg.startsWith("-") && !parsed.shiftId) {
      parsed.shiftId = arg;
    }
  }
  return parsed;
}

/**
 * Resolves safe shift run directory for CLI args.
 * @param {string} rawShiftId
 * @param {string} [runsRoot]
 * @returns {string}
 */
export function resolveCliShiftDir(rawShiftId = "latest", runsRoot = join(process.cwd(), "runs")) {
  if (!/^[a-zA-Z0-9_-]{1,80}$/.test(rawShiftId)) {
    throw new Error("Invalid shift ID");
  }

  if (!existsSync(runsRoot)) {
    mkdirSync(runsRoot, { recursive: true });
  }

  const entries = readdirSync(runsRoot);
  const matchedEntry = entries.find((e) => e === rawShiftId);
  const targetSubDir = matchedEntry || rawShiftId;

  return validateRunDir(join(runsRoot, targetSubDir));
}

if (process.argv[1] && process.argv[1].endsWith("morning-report.mjs")) {
  loadEnvIfPresent();
  const cli = parseReportCliArgs(process.argv.slice(2));
  const targetDir = cli.runDir
    ? validateRunDir(cli.runDir)
    : resolveCliShiftDir(cli.shiftId || "latest");
  generateMorningReport({ runDir: targetDir });
  console.log(`Generated morning report artifacts in ${targetDir}`);
}
