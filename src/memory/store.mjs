/**
 * NightGate Memory Store backed by @future-agi/omega-memory FileMemoryStore.
 */

import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { FileMemoryStore } from "@future-agi/omega-memory";

const QUARANTINE_STATUSES = new Set([
  "DO_NOT_RETRY_TONIGHT",
  "BLOCKED_FOR_HUMAN",
  "PROMOTED",
  "FAILED_ERROR",
  "SUPERSEDED_BY_OPEN_PR",
]);

const TERMINAL_STATUSES = new Set([
  ...QUARANTINE_STATUSES,
  "REJECTED",
]);

export class NightGateMemoryStore {
  /**
   * @param {string} filePath
   */
  constructor(filePath) {
    if (!filePath || typeof filePath !== "string") {
      throw new TypeError("filePath must be a non-empty string");
    }
    const parentDir = dirname(filePath);
    if (parentDir && parentDir !== "." && parentDir !== "/") {
      mkdirSync(parentDir, { recursive: true });
    }
    this.filePath = filePath;
    this.store = new FileMemoryStore(filePath);
  }

  /**
   * Records an issue attempt outcome in memory.
   * @param {{ issueKey: string, status: string, attempts: number, reason: string, branch?: string, prUrl?: string, cycleId?: string }} param0
   */
  async recordIssueOutcome({ issueKey, status, attempts, reason, branch, prUrl, cycleId }) {
    const metadata = {
      issueKey,
      status,
      attempts,
      reason,
      branch: branch ?? null,
      prUrl: prUrl ?? null,
      cycleId: cycleId ?? null,
      recordedAt: new Date().toISOString(),
    };

    return this.store.put({
      kind: "episodic",
      scope: "global",
      importance: 0.7,
      content: `Issue ${issueKey} outcome: ${status} after ${attempts} attempt(s). Reason: ${reason}`,
      tags: ["nightgate", "issue", issueKey, status],
      metadata,
    });
  }

  /**
   * Records a flaky test observation in memory.
   * @param {{ testFile: string, passedRuns: number, totalRuns: number, cycleId?: string }} param0
   */
  async recordFlakeObservation({ testFile, passedRuns, totalRuns, cycleId }) {
    const metadata = {
      testFile,
      passedRuns,
      totalRuns,
      cycleId: cycleId ?? null,
      recordedAt: new Date().toISOString(),
    };

    return this.store.put({
      kind: "episodic",
      scope: "global",
      importance: 0.6,
      content: `Flaky test observation for ${testFile}: ${passedRuns}/${totalRuns} passed in cycle ${cycleId ?? "unknown"}`,
      tags: ["nightgate", "flake", testFile],
      metadata,
    });
  }

  /**
   * Retrieves all records and status history for a given issue key.
   * @param {string} issueKey
   * @returns {Promise<{ attempts: number, quarantined: boolean, processed: boolean, lastStatus: string | null, records: any[] }>}
   */
  async getIssueHistory(issueKey) {
    const allRecords = await this.store.list();
    const records = allRecords.filter((rec) => {
      const meta = rec?.metadata;
      const tags = Array.isArray(rec?.tags) ? rec.tags : [];
      return meta?.issueKey === issueKey || tags.includes(issueKey);
    });

    let maxAttempts = 0;
    let quarantined = false;
    let processed = false;
    let lastStatus = null;

    for (const rec of records) {
      const meta = rec?.metadata ?? {};
      const status = meta.status ?? null;
      if (status) {
        lastStatus = status;
      }

      const recAttempts = Number(meta.attempts) || 0;
      if (recAttempts > maxAttempts) {
        maxAttempts = recAttempts;
      }

      if (QUARANTINE_STATUSES.has(status) || recAttempts >= 2) {
        quarantined = true;
      }
      if (TERMINAL_STATUSES.has(status)) {
        processed = true;
      }
    }

    return {
      attempts: maxAttempts,
      quarantined,
      processed,
      lastStatus,
      records,
    };
  }

  /**
   * Checks whether an issue should be skipped during the overnight shift.
   * @param {string} issueKey
   * @param {number} [maxRetries=2]
   * @returns {Promise<{ skip: boolean, reason: string }>}
   */
  async shouldSkipIssue(issueKey, maxRetries = 2) {
    const history = await this.getIssueHistory(issueKey);

    if (history.quarantined || history.processed) {
      return {
        skip: true,
        reason: `Issue ${issueKey} already processed/quarantined (lastStatus: ${history.lastStatus}, attempts: ${history.attempts})`,
      };
    }

    if (history.attempts >= maxRetries) {
      return {
        skip: true,
        reason: `Issue ${issueKey} reached max retries (${history.attempts}/${maxRetries})`,
      };
    }

    return {
      skip: false,
      reason: `Issue ${issueKey} is eligible for processing`,
    };
  }

  /**
   * Aggregates summary counts across stored records.
   */
  async getSummary() {
    const allRecords = await this.store.list();
    let promotedCount = 0;
    let blockedCount = 0;
    let rejectedCount = 0;
    let suppressedCount = 0;
    let flakeObservations = 0;

    for (const rec of allRecords) {
      const tags = Array.isArray(rec?.tags) ? rec.tags : [];
      const status = rec?.metadata?.status;

      if (status === "PROMOTED" || tags.includes("PROMOTED")) {
        promotedCount += 1;
      }
      if (status === "BLOCKED_FOR_HUMAN" || tags.includes("BLOCKED_FOR_HUMAN")) {
        blockedCount += 1;
      }
      if (status === "SUPERSEDED_BY_OPEN_PR" || tags.includes("SUPERSEDED_BY_OPEN_PR")) {
        suppressedCount += 1;
      }
      if (
        status === "REJECTED" ||
        status === "DO_NOT_RETRY_TONIGHT" ||
        tags.includes("REJECTED") ||
        tags.includes("DO_NOT_RETRY_TONIGHT")
      ) {
        rejectedCount += 1;
      }
      if (tags.includes("flake")) {
        flakeObservations += 1;
      }
    }

    return {
      totalRecords: allRecords.length,
      promotedCount,
      blockedCount,
      rejectedCount,
      suppressedCount,
      flakeObservations,
    };
  }
}
