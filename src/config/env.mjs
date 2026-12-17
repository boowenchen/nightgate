/**
 * Lightweight .env loader for NightGate CLI entrypoints.
 * Preserves variables already present in process.env.
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Loads KEY=VALUE pairs from a .env file into targetEnv without overwriting existing keys.
 * @param {string} [envPath]
 * @param {Record<string, string | undefined>} [targetEnv]
 * @returns {number} Number of variables loaded
 */
export function loadEnvIfPresent(envPath = resolve(process.cwd(), ".env"), targetEnv = process.env) {
  if (!envPath || !existsSync(envPath)) {
    return 0;
  }

  let loaded = 0;
  const raw = readFileSync(envPath, "utf8");
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      continue;
    }
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = trimmed.slice(0, eqIndex).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || targetEnv[key] !== undefined) {
      continue;
    }
    let val = trimmed.slice(eqIndex + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    targetEnv[key] = val;
    loaded += 1;
  }
  return loaded;
}
