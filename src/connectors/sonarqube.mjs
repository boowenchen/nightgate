/**
 * NightGate SonarQube / SonarCloud Connector & Vortex Status Inspection
 * Production ESM module. SonarQube compliant.
 */

import { safeExecFileSync } from "../utils/safe-exec.mjs";

/**
 * Returns Basic auth headers for SonarQube API requests.
 * @param {string} token
 * @returns {{ Authorization: string }}
 */
export function authHeaders(token) {
  const encoded = Buffer.from(`${token}:`).toString("base64");
  return { Authorization: `Basic ${encoded}` };
}

/**
 * Helper to perform GET requests against SonarQube API with JSON parsing.
 * @param {string} url
 * @param {string} token
 * @returns {Promise<any>}
 */
async function fetchSonarJson(url, token) {
  const res = await fetch(url, {
    method: "GET",
    headers: {
      ...authHeaders(token),
      Accept: "application/json",
    },
  });
  if (!res.ok) {
    throw new Error(`Sonar API request failed with status ${res.status}: ${res.statusText} (${url})`);
  }
  return res.json();
}

/**
 * Fetches open issues from SonarQube / SonarCloud.
 * @param {{ projectKey: string, token: string, baseUrl?: string, branch?: string, pageSize?: number }} options
 */
export async function fetchOpenIssues({
  projectKey,
  token,
  baseUrl = "https://sonarcloud.io",
  branch,
  pageSize = 50,
}) {
  const url = new URL(`${baseUrl}/api/issues/search`);
  url.searchParams.set("componentKeys", projectKey);
  url.searchParams.set("resolved", "false");
  url.searchParams.set("ps", String(pageSize));
  if (branch) {
    url.searchParams.set("branch", branch);
  }

  const data = await fetchSonarJson(url.toString(), token);
  const issues = Array.isArray(data?.issues) ? data.issues : [];

  return issues.map((iss) => {
    const rawComp = iss.component || "";
    const compParts = rawComp.split(":");
    const filePath = compParts.length > 1 ? compParts.slice(1).join(":") : rawComp;

    return {
      key: iss.key,
      rule: iss.rule,
      severity: iss.severity,
      type: iss.type,
      message: iss.message,
      component: iss.component,
      filePath,
      line: iss.line ?? iss.textRange?.startLine ?? null,
      effort: iss.effort ?? null,
      status: iss.status,
    };
  });
}

/**
 * Fetches security hotspots from SonarQube / SonarCloud.
 * @param {{ projectKey: string, token: string, baseUrl?: string, branch?: string }} options
 */
export async function fetchSecurityHotspots({
  projectKey,
  token,
  baseUrl = "https://sonarcloud.io",
  branch,
}) {
  const url = new URL(`${baseUrl}/api/hotspots/search`);
  url.searchParams.set("projectKey", projectKey);
  url.searchParams.set("status", "TO_REVIEW");
  if (branch) {
    url.searchParams.set("branch", branch);
  }

  const data = await fetchSonarJson(url.toString(), token);
  const hotspots = Array.isArray(data?.hotspots) ? data.hotspots : [];

  return hotspots.map((h) => {
    const rawComp = h.component || "";
    const compParts = rawComp.split(":");
    const filePath = compParts.length > 1 ? compParts.slice(1).join(":") : rawComp;

    return {
      key: h.key,
      rule: h.securityCategory || "SECURITY_HOTSPOT",
      severity: h.vulnerabilityProbability || "HIGH",
      type: "SECURITY_HOTSPOT",
      message: h.message,
      component: h.component,
      filePath,
      line: h.line ?? null,
      status: h.status,
    };
  });
}

/**
 * Fetches Compute Engine activity and component status.
 * @param {{ projectKey: string, token: string, baseUrl?: string, branch?: string }} options
 */
export async function fetchCeActivity({
  projectKey,
  token,
  baseUrl = "https://sonarcloud.io",
  branch,
}) {
  const actUrl = new URL(`${baseUrl}/api/ce/activity`);
  actUrl.searchParams.set("component", projectKey);
  actUrl.searchParams.set("ps", "5");
  if (branch) {
    actUrl.searchParams.set("branch", branch);
  }

  const compUrl = new URL(`${baseUrl}/api/ce/component`);
  compUrl.searchParams.set("component", projectKey);
  if (branch) {
    compUrl.searchParams.set("branch", branch);
  }

  const [activity, component] = await Promise.all([
    fetchSonarJson(actUrl.toString(), token),
    fetchSonarJson(compUrl.toString(), token),
  ]);

  return { activity, component };
}

/**
 * Fetches Quality Gate status for a project or branch.
 * @param {{ projectKey: string, token: string, baseUrl?: string, branch?: string }} options
 */
export async function fetchQualityGateStatus({
  projectKey,
  token,
  baseUrl = "https://sonarcloud.io",
  branch,
}) {
  const url = new URL(`${baseUrl}/api/qualitygates/project_status`);
  url.searchParams.set("projectKey", projectKey);
  if (branch) {
    url.searchParams.set("branch", branch);
  }

  const raw = await fetchSonarJson(url.toString(), token);
  const projectStatus = raw?.projectStatus ?? {};

  return {
    status: projectStatus.status ?? "UNKNOWN",
    conditions: projectStatus.conditions ?? [],
    raw,
  };
}

/**
 * Waits for CE task on a branch to complete, then fetches quality gate status.
 * @param {{ projectKey: string, token: string, baseUrl?: string, branch?: string, minSubmittedAt?: string | number, pollIntervalMs?: number, timeoutMs?: number }} options
 */
export async function waitForBranchQualityGate({
  projectKey,
  token,
  baseUrl = "https://sonarcloud.io",
  branch,
  minSubmittedAt,
  pollIntervalMs = 10000,
  timeoutMs = 240000,
}) {
  const startTime = Date.now();
  const minSubmittedTime = minSubmittedAt ? new Date(minSubmittedAt).getTime() : 0;

  while (Date.now() - startTime < timeoutMs) {
    const { activity, component } = await fetchCeActivity({ projectKey, token, baseUrl, branch });
    const currentTask = component?.current;
    const isComponentExecuting = currentTask && (currentTask.status === "PENDING" || currentTask.status === "IN_PROGRESS");

    if (!isComponentExecuting) {
      const tasks = Array.isArray(activity?.tasks) ? activity.tasks : [];
      const branchTask = tasks.find((t) => {
        const matchesBranch = !branch || t.branch === branch;
        if (!matchesBranch) return false;
        if (minSubmittedTime > 0) {
          const submittedAtTime = new Date(t.submittedAt).getTime();
          return submittedAtTime >= minSubmittedTime;
        }
        return true;
      });

      if (branchTask) {
        if (branchTask.status === "SUCCESS") {
          const gate = await fetchQualityGateStatus({ projectKey, token, baseUrl, branch });
          return {
            ok: gate.status === "OK",
            gateStatus: gate.status,
            ceTaskId: branchTask.id,
            ceStatus: branchTask.status,
            conditions: gate.conditions,
          };
        }
        if (branchTask.status === "FAILED" || branchTask.status === "CANCELED") {
          return {
            ok: false,
            gateStatus: "ERROR",
            ceTaskId: branchTask.id,
            ceStatus: branchTask.status,
            conditions: [],
          };
        }
      }
    }

    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }

  throw new Error(`Timed out waiting for branch quality gate after ${timeoutMs}ms`);
}

/**
 * Checks vortex status using tirion CLI.
 * @param {{ cwd?: string }} [options={}]
 * @returns {{ ready: boolean, exitCode: number, parsed: any, raw: string }}
 */
export function checkVortexStatus({ cwd = process.cwd() } = {}) {
  try {
    const stdout = safeExecFileSync("tirion", ["vortex", "status", "--json"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });

    let parsed = null;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }

    return {
      ready: true,
      exitCode: 0,
      parsed,
      raw: stdout,
    };
  } catch (error) {
    const exitCode = typeof error?.status === "number" ? error.status : 1;
    const raw = (error?.stdout ?? error?.stderr ?? String(error ?? "")).toString();
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }

    return {
      ready: false,
      exitCode,
      parsed,
      raw,
    };
  }
}
