/**
 * NightGate Policy Configuration & Issue Risk Classification
 * Production ESM module. SonarQube compliant.
 */

export const DEFAULT_POLICY = Object.freeze({
  protectedPaths: Object.freeze([
    "src/auth/",
    "auth/",
    "migrations/",
    ".github/",
    "package-lock.json",
    ".env",
  ]),
  highRiskRules: Object.freeze(["S2068", "S6418", "S5659", "S4830"]),
  maxFilesPerPatch: 4,
  maxRetriesPerIssue: 2,
  soakRuns: 3,
  sonarGatePollIntervalMs: 10000,
  sonarGateTimeoutMs: 240000,
  shiftTargetHours: 7,
  cycleCount: 14,
});

/**
 * Normalizes a repo path by stripping leading './' and converting backslashes to '/'.
 * @param {string} filePath
 * @returns {string}
 */
export function normalizeRepoPath(filePath) {
  if (typeof filePath !== "string") {
    return "";
  }
  let normalized = filePath.replace(/\\/g, "/");
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * Checks whether a file path falls under any protected path in the policy.
 * @param {string} filePath
 * @param {typeof DEFAULT_POLICY} [policy=DEFAULT_POLICY]
 * @returns {boolean}
 */
export function isProtectedPath(filePath, policy = DEFAULT_POLICY) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) {
    return false;
  }
  const protectedList = policy?.protectedPaths ?? DEFAULT_POLICY.protectedPaths;
  return protectedList.some((prefix) => {
    const normalizedPrefix = normalizeRepoPath(prefix);
    return norm === normalizedPrefix || norm.startsWith(normalizedPrefix);
  });
}

/**
 * Classifies the risk level of an issue based on file path, type, and rule.
 * @param {object} issue
 * @param {typeof DEFAULT_POLICY} [policy=DEFAULT_POLICY]
 * @returns {{ risk: "high" | "medium" | "low", action: "BLOCKED_FOR_HUMAN" | "AUTO_FIX", reason: string }}
 */
export function classifyIssueRisk(issue, policy = DEFAULT_POLICY) {
  if (!issue || typeof issue !== "object") {
    return {
      risk: "high",
      action: "BLOCKED_FOR_HUMAN",
      reason: "Invalid issue payload provided",
    };
  }

  const effectivePolicy = policy ?? DEFAULT_POLICY;
  const filePath = issue.filePath || "";

  if (isProtectedPath(filePath, effectivePolicy)) {
    return {
      risk: "high",
      action: "BLOCKED_FOR_HUMAN",
      reason: `File path '${filePath}' matches protected path policy`,
    };
  }

  if (issue.type === "SECURITY_HOTSPOT") {
    return {
      risk: "high",
      action: "BLOCKED_FOR_HUMAN",
      reason: "Security hotspots require human review and cannot be auto-fixed",
    };
  }

  const highRiskRules = effectivePolicy.highRiskRules ?? DEFAULT_POLICY.highRiskRules;
  const ruleStr = String(issue.rule || "");
  const matchedRule = highRiskRules.find((r) => ruleStr.includes(r));
  if (matchedRule) {
    return {
      risk: "high",
      action: "BLOCKED_FOR_HUMAN",
      reason: `Rule '${ruleStr}' matches high-risk security rule '${matchedRule}'`,
    };
  }

  return {
    risk: "low",
    action: "AUTO_FIX",
    reason: "Safe isolated tech-debt or test repair within policy bounds",
  };
}
