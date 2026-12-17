import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { tmpdir } from "node:os";

export const SAFE_FIXED_PATH = "/usr/local/node24/bin:/usr/local/bin:/usr/bin:/bin";

const ALLOWED_BINARIES = new Map([
  ["git", null],
  ["gh", null],
  ["tirion", null],
  ["npm", null],
  ["node", null],
]);

const TRUSTED_DIRS = [
  ...(process.execPath ? [dirname(process.execPath)] : []),
  "/usr/local/node24/bin",
  "/usr/local/bin",
  "/usr/bin",
  "/bin",
];

export function resolveSafeBinary(name, { allowFallback = false } = {}) {
  if (!ALLOWED_BINARIES.has(name)) {
    throw new Error(`Binary '${name}' is not in the allowed binary list`);
  }

  if (name === "node" && process.execPath) {
    if (existsSync(process.execPath)) {
      return process.execPath;
    }
  }

  for (const dir of TRUSTED_DIRS) {
    const candidate = `${dir}/${name}`;
    if (existsSync(candidate)) {
      return candidate;
    }
  }

  if (allowFallback) {
    return join("/usr/local/bin", name);
  }

  throw new Error(`Binary '${name}' not found in safe fixed directories`);
}

export function safeExecFileSync(binaryName, args = [], options = {}) {
  const binaryPath = resolveSafeBinary(binaryName);
  const combinedEnv = {
    ...process.env,
    ...(options.env || {}),
    PATH: SAFE_FIXED_PATH,
  };
  for (const [k, v] of Object.entries(combinedEnv)) {
    if (v === undefined) {
      delete combinedEnv[k];
    }
  }
  return execFileSync(binaryPath, args, {
    ...options,
    env: combinedEnv,
  });
}

export function resolveSafePath(baseDir, ...segments) {
  const resolvedBase = resolve(baseDir);
  const resolvedTarget = resolve(baseDir, ...segments);

  if (resolvedTarget === resolvedBase || resolvedTarget.startsWith(resolvedBase + sep)) {
    return resolvedTarget;
  }

  throw new Error(`Path traversal detected: '${resolvedTarget}' is outside base directory '${resolvedBase}'`);
}

export function validateRunDir(inputPath) {
  if (!inputPath || typeof inputPath !== "string") {
    throw new Error("Invalid runDir input path");
  }

  const resolved = resolve(inputPath);
  const cwd = resolve(process.cwd());
  const allowedRoots = [
    resolve(cwd, "runs"),
    cwd,
    resolve(tmpdir()),
  ];

  const isAllowed = allowedRoots.some(
    (root) => resolved === root || resolved.startsWith(root + sep)
  );

  if (!isAllowed) {
    throw new Error(`runDir '${resolved}' is not inside allowed base directories`);
  }

  return resolved;
}
