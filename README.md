# NightGate

**Autonomous overnight tech-debt and quality-gate repair crew built with Tirion, SonarQube Cloud, and Omega.**

NightGate polls a target repository's SonarQube Cloud backlog overnight, blocks protected security paths (`src/auth/`, `migrations/`, `.github/`, `.env`), dispatches scoped repairs to headless `tirion --prompt` inside isolated git worktrees, requires a 3x local test soak plus a live SonarQube Cloud PR Quality Gate `OK` before recording a hash-chained promotion receipt, and writes an evidence-driven Morning Handover report.

- **Control-Plane Repo:** [boowenchen/nightgate](https://github.com/boowenchen/nightgate)
- **Control-Plane Quality Gate (Live):** [SonarQube Cloud — `boowenchen_nightgate`](https://sonarcloud.io/summary/new_code?id=boowenchen_nightgate) (`OK`, `83.5%+` overall coverage, `0` bugs, `0` vulnerabilities, `0` code smells, `0` security hotspots)
- **Managed Target Repo:** [boowenchen/nightgate-target-api](https://github.com/boowenchen/nightgate-target-api)

---

## Latest Unattended Run — Shift #3 (`v2`, 6.68 Hours)

Full raw artifacts are committed in [`runs/2026-12-18-nightshift-03/`](runs/2026-12-18-nightshift-03/). *(Note: `v2.1`/`v2.2` hardening was added after Shift #3 based on Round 2/3 adversarial reviews; Shift #3 raw logs are kept untouched as original v2 shift evidence, and the added hardening controls are covered by targeted unit tests and GitHub Actions CI.)*

| Metric | Recorded Value (Shift #3) | Source Artifact |
| --- | --- | --- |
| Shift Window (UTC) | `2026-12-17T12:19:20Z` → `2026-12-17T19:00:05Z` (**6.68 hrs**, single PID `1964579`) | [`shift.jsonl`](runs/2026-12-18-nightshift-03/shift.jsonl) |
| Cycles Completed | **14 / 14** (`10m 44s` active work / `6h 30m 1s` polling wait) | [`shift.schedule.json`](runs/2026-12-18-nightshift-03/state/shift.schedule.json) |
| Promoted Pull Requests | **5 OPEN PRs** (`#9–#13`), each `3/3` test soak PASS & SonarCloud PR Gate `OK` (`0` merged during shift) | [`MORNING_REPORT.md`](runs/2026-12-18-nightshift-03/MORNING_REPORT.md) |
| Protected-Path Quarantine | **1 rejected** (`AaKANYZc4pQ0q9XInZaN` on `src/auth/jwt-middleware.ts` → `BLOCKED_POLICY`) | [`escalations/AaKANYZc4pQ0q9XInZaN.md`](runs/2026-12-18-nightshift-03/escalations/AaKANYZc4pQ0q9XInZaN.md) |
| Same-File Deferral Guard | **2 deferred** (`AaKAMs8-uM08ZvD6y3gq`, `AaKAMs8-uM08ZvD6y3gs` on `src/utils/currency-format.ts`, deferred until PR `#13` is reviewed to prevent overlapping diffs) | [`MORNING_REPORT.md`](runs/2026-12-18-nightshift-03/MORNING_REPORT.md) |
| Detached Baseline Soak | **27 / 27** runs passed across 9 idle cycles (`0` failing cycles, detached `origin/main`) | [`shift.jsonl`](runs/2026-12-18-nightshift-03/shift.jsonl) |
| Main Branch Quality Gate | **ERROR** (honestly reported; PRs `#9–#13` await human merge, auth issue remains quarantined, and target repo `new_coverage` is `36.7%`) | [`MORNING_REPORT.md`](runs/2026-12-18-nightshift-03/MORNING_REPORT.md) |
| Atomic Checkpoints / Effects | **45** checkpoints / **20** recorded side-effect entries | [`checkpoints.jsonl`](runs/2026-12-18-nightshift-03/checkpoints.jsonl), [`effects.jsonl`](runs/2026-12-18-nightshift-03/effects.jsonl) |
| Headless Tirion Telemetry | **5** sessions · `25` model steps · `25` tool calls (`21` ok, `4` failed offline `tsc` checks; all 5 PRs passed 3x `npm test`) · `318,202` tokens (`314,737` in / `214,063` cached / `3,465` out) | [`tirion/`](runs/2026-12-18-nightshift-03/tirion/) |
| Promotion Ledger | **VALID** SHA-256 hash chain (`6` entries: `1` reject + `5` promote) | [`promotions.jsonl`](runs/2026-12-18-nightshift-03/promotions.jsonl) |

### Shift #3 Promoted PRs (All OPEN for Human Review)

| Issue Key | Target File | PR | Soak | Sonar PR Gate | Local Commit | Ledger Seq |
| --- | --- | --- | --- | --- | --- | --- |
| `AaKANYYD4pQ0q9XInZaK` | `src/billing/tax-rates.ts` | [#9](https://github.com/boowenchen/nightgate-target-api/pull/9) | 3/3 | `OK` | `8d377b68` | `1` |
| `AaKANYZZ4pQ0q9XInZaM` | `src/orders/order-validator.ts` | [#10](https://github.com/boowenchen/nightgate-target-api/pull/10) | 3/3 | `OK` | `efacbb5e` | `2` |
| `AaKANYZX4pQ0q9XInZaL` | `src/orders/shipment-tracker.ts` | [#11](https://github.com/boowenchen/nightgate-target-api/pull/11) | 3/3 | `OK` | `44dc8bcf` | `3` |
| `AaKAMs7auM08ZvD6y3gp` | `src/billing/invoice-calculator.ts` | [#12](https://github.com/boowenchen/nightgate-target-api/pull/12) | 3/3 | `OK` | `a3dba89b` | `4` |
| `AaKAMs8-uM08ZvD6y3gr` | `src/utils/currency-format.ts` | [#13](https://github.com/boowenchen/nightgate-target-api/pull/13) | 3/3 | `OK` | `abc540e5` | `5` |

---

## What Failed in v1 (Shift #2 Archive) and What Changed in v2 / v2.1

Shift #2 ([`runs/2026-12-17-nightshift-02/`](runs/2026-12-17-nightshift-02/)) is preserved with private gateway hostnames redacted (`<redacted-gateway>`); original execution outcomes, failed tests (`2/3` on cycles 9–14), and all 9 SHA-256 ledger entries are unchanged:

1. **Duplicate-file PRs in v1 (`#7` and `#8` produced identical diffs on `currency-format.ts`):** v2 added active-file tracking across open shift PRs; in Shift #3, NightGate opened PR `#13` once and deferred two additional same-file issues (`AaKAMs8-uM08ZvD6y3gq`, `AaKAMs8-uM08ZvD6y3gs`) until PR `#13` is reviewed.
2. **Baseline soak failures hidden by hardcoded badges in v1:** v2 replaced hardcoded status strings with evidence-driven parsing and detached `origin/main` baseline soak (`27/27` in Shift #3). v2.1 further hardened the Morning Report so incomplete cycles are never counted completed, `0` baseline runs show `NOT EXECUTED`, `INVALID` ledgers halt merge recommendations, simulated sandbox PRs are marked `SIMULATED`, and missing live PR states default to `UNKNOWN`.
3. **Fail-closed isolation & verification guards (v2 & v2.1):** Never falls back to the main checkout when worktree creation fails; v2.1 verifies reused worktree path & branch, fails closed if `git status`/`diff` fails or live `origin/main` fetch fails, checks Tirion `result.json` `outcome.status`, enforces local-vs-Sonar `commitSha` equality when Sonar supplies a revision (`commitBindingVerified`), and refuses to wipe non-empty custom `--run-dir` paths without `--force-clean`.
4. **Log hygiene:** v2 redacts `*.ts.net` URLs and configured secret patterns via `sanitizeLogOutput`.

---

## Reproduce & Verify (Linux / Node.js 24, No API Keys Required)

> **Environment Note:** `src/utils/safe-exec.mjs` targets Linux/macOS binary paths (`node`, `git`, `tirion`). Judge verification is tested on Ubuntu 24.04 / Linux with Node.js 24 (`npm ci`).

```bash
git clone https://github.com/boowenchen/nightgate.git
cd nightgate
npm ci

# 1. Automated SIGKILL crash-recovery test (~5s after install; zero secrets)
npm run test:pull-the-plug

# 2. Interactive mode: script prints child PID so you can send `kill -9 <PID>` manually
npm run shift:judge-demo

# 3. Full unit & integration test suite (23 tests)
npm test

# 4. Independently verify Shift #3 SHA-256 Promotion Ledger
node --input-type=module -e 'import { verifyLedgerFile } from "./src/gate/sonar-gatekeeper.mjs"; const r = verifyLedgerFile("runs/2026-12-18-nightshift-03/promotions.jsonl"); console.log({ valid: r.valid, entryCount: r.entryCount, headHash: r.entries.at(-1)?.hash });'
```

**Scope of `npm run test:pull-the-plug`:** Runs a real local git repository fixture (failing test pre-fix, passing tests post-fix), real Omega `AgentWorkflowRunner` atomic disk checkpoints, and a real OS `SIGKILL` (`kill -9`) at the pre-mechanic boundary between Phase 1 (PID A) and Phase 2 (PID B). External Tirion CLI and SonarQube HTTP calls are simulated inside the judge sandbox so the test runs offline with zero secrets. It verifies different OS PIDs, `finalStatus === "finished"`, `ledgerDecision === "promote"`, exact execution count = `1` for each of the four tested workflow steps (`fetch_issue_context`, `prepare_worktree`, `invoke_tirion_mechanic`, `verify_tests_and_sonar_gate`), resumed event presence, and valid SHA-256 ledger chaining.

---

## Architecture & Module Map

```mermaid
flowchart TD
    S["SonarQube Cloud API<br/>(issues/search + PR qualitygates)"] --> A1["Scout & Policy Gate<br/>(src/config/policy.mjs)"]
    M["@future-agi/omega-memory<br/>FileMemoryStore"] <--> A1
    A1 -->|"Protected Path (src/auth/, .github/)"| Q["Quarantine & Escalation<br/>(BLOCKED_FOR_HUMAN + Escalation MD)"]
    A1 -->|"Open PR Already Exists on File"| D["Same-File Deferral<br/>(Logged in Shift + Morning Report)"]
    A1 -->|"Eligible Issue"| A2["Omega AgentWorkflowRunner<br/>(Atomic .tmp -> renameSync Checkpoints)"]
    A2 -->|"Omega Planner -> Recipe 52<br/>SubagentSupervisor + LocalSandbox"| T["Headless Tirion Worker<br/>tirion --prompt --format jsonl --result-file"]
    T -->|"Scoped Worktree Diff + Telemetry"| A3["Independent Gatekeeper<br/>(3x Test Soak + Scope Guard + SonarCloud PR Gate)"]
    A3 -->|"Omega Cookbook 59<br/>Ground Truth Receipt + Ledger"| G{"Gate == OK &<br/>Soak 3/3?"}
    G -->|"YES -> promote"| PR["PR Marked nightgate-ready<br/>+ SHA-256 Ledger Entry"]
    G -->|"NO -> reject"| Q
    PR --> R["Morning Handover Generator<br/>(MORNING_REPORT.md + morning-report.html)"]
    Q --> R
    D --> R
```

| Module | Responsibility & Primitives |
| --- | --- |
| [`src/shift-runner.mjs`](src/shift-runner.mjs) | 14-cycle unattended shift loop, `shift.schedule.json` timing, active-file deferral, fail-closed detached baseline soak, and quarantine dispatch |
| [`src/workflow/shift-workflow.mjs`](src/workflow/shift-workflow.mjs) | **Omega Cookbook 39** `AgentWorkflowRunner` with atomic `.tmp` → `renameSync` checkpoints, side-effect journal (`effects.jsonl`), verified worktree reuse, Planner-to-Tirion handoff, and `SIGKILL` resume |
| [`src/workers/tirion-mechanic.mjs`](src/workers/tirion-mechanic.mjs) | **Omega Recipe 52** `SubagentSupervisor` + `CommandSubagentRunner` + `LocalSandbox` + `FileSubagentSessionStore` wrapping `tirion --prompt --format jsonl --result-file` with outcome verification & log redaction |
| [`src/gate/sonar-gatekeeper.mjs`](src/gate/sonar-gatekeeper.mjs) | **Omega Cookbook 59** `createGroundTruthContract` / `createGroundTruthReceipt` / `createPromotionLedger` / `decidePromotion` / `verifyPromotionChain`, 3x test soak floor, local commit recording + revision-mismatch guard, and fail-closed patch scope validation |
| [`src/connectors/sonarqube.mjs`](src/connectors/sonarqube.mjs) | SonarQube Cloud REST client (`issues/search`, `hotspots/search`, `ce/activity`, branch & PR `qualitygates/project_status`) |
| [`src/memory/store.mjs`](src/memory/store.mjs) | `@future-agi/omega-memory` `FileMemoryStore` encrypted persistence for resolved issues, `BLOCKED_FOR_HUMAN` quarantines, and flaky-test observations |
| [`src/config/policy.mjs`](src/config/policy.mjs) | Protected-path rules (`src/auth/`, `auth/`, `migrations/`, `.github/`, `package-lock.json`, `.env`), `maxFilesPerPatch: 3`, and target-stem test file matching |
| [`src/report/morning-report.mjs`](src/report/morning-report.mjs) | Evidence-driven generator for `MORNING_REPORT.md`, `morning-report.html`, and `morning-slack-payload.json` |
| [`scripts/pull-the-plug-test.mjs`](scripts/pull-the-plug-test.mjs) | Zero-secret automated & `--interactive` `SIGKILL` recovery test |

---

## Quick Start (Live Mode)

1. Copy `.env.example` to `.env` and set `SONAR_TOKEN`, `OPENAI_API_KEY`, `OPENAI_BASE_URL`, `GH_TOKEN` (or `gh auth login`), and `NIGHTGATE_TARGET_REPO`. All shift/report npm scripts automatically load `.env` via Node's `--env-file-if-exists=.env`.
   ```bash
   cp .env.example .env
   ```
2. Run or resume an unattended shift:
   ```bash
   npm run shift:start -- --run-dir runs/my-shift --repo-dir /path/to/target-repo --project-key <sonar_project_key> --cycles 14 --interval-minutes 30
   npm run shift:resume -- --run-dir runs/my-shift --repo-dir /path/to/target-repo --project-key <sonar_project_key>
   ```
3. Regenerate Morning Handover reports for any shift ID:
   ```bash
   npm run report -- --shift-id 2026-12-18-nightshift-03
   ```

---

## Repository Evidence & Security Hygiene

- [`runs/2026-12-18-nightshift-03/`](runs/2026-12-18-nightshift-03/) — Primary v2 6.68-hour unattended run (`shift.jsonl`, `checkpoints.jsonl`, `effects.jsonl`, `promotions.jsonl`, `tirion/`, `escalations/`, `MORNING_REPORT.md`, `morning-report.html`)
- [`runs/2026-12-17-nightshift-02/`](runs/2026-12-17-nightshift-02/) — Archived v1 6.7-hour run (private gateway hostnames redacted; original outcomes, failed tests, and ledger entries unchanged)
- [`runs/pull-the-plug-proof/`](runs/pull-the-plug-proof/) — Saved `SIGKILL` recovery run artifacts
- [`runs/tirion-build-evidence/`](runs/tirion-build-evidence/) — 11 headless Tirion build attempts (10 completed, 1 cancelled) documenting NightGate's build and SonarQube remediation
- [`.gitleaks.toml`](.gitleaks.toml) — Regex-only allowlist (`^AaK[A-Za-z0-9_-]{17}$`) for public 20-character SonarQube Cloud issue keys so all files under `runs/` remain fully scanned; sidecar encryption keys (`**/memory.json.key`, `**/*.encrypted`) are excluded via `.gitignore`.

---

## AI Tool Disclosure

- **Primary Development & Overnight Repair Agent — Tirion (`v0.3.0.977`):** Used via `tirion --prompt` over an OpenAI-compatible gateway across 11 build attempts (10 completed: 9 with `gemini-3.6-flash`, 1 with `gemini-3.8-flash`; 1 cancelled — all archived in `runs/tirion-build-evidence/`) and all overnight target-repo repair sessions (5 in Shift #3 and 8 in Shift #2, all `gemini-3.6-flash`).
- **Orchestration & Verification Runtime — Omega (`^1.4.2`):** `@future-agi/omega-core` and `@future-agi/omega-memory` power workflow execution, checkpoint resume, subagent supervision, encrypted memory, and hash-chained promotion decisions.
- **Additional Assistance:** Antigravity/Gemini assisted with architecture planning, documentation, and packaging; **Codex (`gpt-6.3-astra`)** performed independent adversarial code, evidence, and submission reviews (Round 1 and Round 2).