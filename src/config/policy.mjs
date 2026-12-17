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
  maxFilesPerPatch: 3,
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
 * Checks whether a repo file path is a unit/integration test file.
 * @param {string} filePath
 * @returns {boolean}
 */
export function isTestFilePath(filePath) {
  const norm = normalizeRepoPath(filePath);
  if (!norm) {
    return false;
  }
  return (
    norm.startsWith("test/") ||
    norm.startsWith("tests/") ||
    norm.includes(".test.") ||
    norm.includes(".spec.")
  );
}

/**
 * Validates that a patch's touched files stay strictly inside policy bounds and assigned issue scope.
 * @param {{ touchedFiles: string[], targetFilePath?: string, policy?: typeof DEFAULT_POLICY }} params
 * @returns {{ ok: boolean, reason: string, touchedFiles: string[], violations: string[] }}
 */
export function validatePatchScope({ touchedFiles = [], targetFilePath = "", policy = DEFAULT_POLICY }) {
  const effectivePolicy = policy ?? DEFAULT_POLICY;
  const maxFiles = effectivePolicy.maxFilesPerPatch ?? DEFAULT_POLICY.maxFilesPerPatch;
  const normalizedFiles = [...new Set(touchedFiles.map(normalizeRepoPath).filter(Boolean))];
  const normalizedTarget = normalizeRepoPath(targetFilePath);
  const violations = [];

  if (normalizedFiles.length === 0) {
    return {
      ok: false,
      reason: "Patch produced no file modifications",
      touchedFiles: normalizedFiles,
      violations: ["empty_diff"],
    };
  }

  const protectedTouched = normalizedFiles.filter((file) => isProtectedPath(file, effectivePolicy));
  if (protectedTouched.length > 0) {
    violations.push(`protected_paths:${protectedTouched.join(",")}`);
  }

  if (normalizedFiles.length > maxFiles) {
    violations.push(`max_files_exceeded:${normalizedFiles.length}>${maxFiles}`);
  }

  if (normalizedTarget) {
    const outOfScope = normalizedFiles.filter(
      (file) => file !== normalizedTarget && !isTestFilePath(file)
    );
    if (outOfScope.length > 0) {
      violations.push(`scope_creep:${outOfScope.join(",")}`);
    }
  }

  if (violations.length > 0) {
    return {
      ok: false,
      reason: `Policy scope violation (${violations.join("; ")})`,
      touchedFiles: normalizedFiles,
      violations,
    };
  }

  return {
    ok: true,
    reason: `Patch scope verified (${normalizedFiles.length}/${maxFiles} file(s): ${normalizedFiles.join(", ")})`,
    touchedFiles: normalizedFiles,
    violations: [],
  };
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
