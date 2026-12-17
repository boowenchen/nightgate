# NightGate

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=boowenchen_nightgate&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=boowenchen_nightgate)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=boowenchen_nightgate&metric=coverage)](https://sonarcloud.io/summary/new_code?id=boowenchen_nightgate)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**Autonomous Overnight Tech-Debt, Flaky-Test & Quality-Gate Repair Crew** powered by **Tirion**, **SonarQube Cloud**, and **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`).

> *"Anyone can let an AI agent spam PRs while you sleep. The hard part is waking up and actually trusting what it touched — and knowing exactly where it pulled the handbrake."*

---

## Verified Unattended Shift #2 Results (6.7 Hours · 0 Human Interventions)

NightGate ran continuously unattended on [`boowenchen/nightgate-target-api`](https://github.com/boowenchen/nightgate-target-api) from **`2026-12-17T03:22:11Z` to `2026-12-17T10:06:25Z`** (**6.7 hours**, **14/14 cycles**, **0 human touches**):

| Metric | Verified Result | Auditable Artifact |
| --- | --- | --- |
| **Unattended Window** | `2026-12-17T03:22:11Z` → `10:06:25Z` (**6.7 hrs**) | [`shift.jsonl`](runs/2026-12-17-nightshift-02/shift.jsonl) |
| **Cycles Completed** | **14 / 14** (`cycle-01` – `cycle-14`, 0 human interventions) | [`state/shift.schedule.json`](runs/2026-12-17-nightshift-02/state/shift.schedule.json) |
| **Green Promoted PRs** | **8 PRs (`#1–#8`)** — all **3/3 soak PASS** + **SonarCloud PR Quality Gate `OK`** | [`MORNING_REPORT.md`](runs/2026-12-17-nightshift-02/MORNING_REPORT.md) |
| **Protected-Path Handbrake** | **1 quarantined** (`src/auth/jwt-middleware.ts`, `BLOCKED_POLICY`) | [`escalations/AaKANYZc4pQ0q9XInZaN.md`](runs/2026-12-17-nightshift-02/escalations/AaKANYZc4pQ0q9XInZaN.md) |
| **Atomic Disk Checkpoints** | **72** crash-safe writes (`.tmp` → `renameSync`) | [`checkpoints.jsonl`](runs/2026-12-17-nightshift-02/checkpoints.jsonl) |
| **Idempotency Effects** | **32** deduplicated side-effect records | [`effects.jsonl`](runs/2026-12-17-nightshift-02/effects.jsonl) |
| **Headless Tirion Sessions** | **8** sessions · **52** model steps · **54** tool calls · **645,872** tokens | [`tirion/`](runs/2026-12-17-nightshift-02/tirion/) |
| **Promotion Ledger Integrity** | **VALID** (9 entries: 1 `reject` + 8 `promote`, SHA-256 tip `cccc54df...`) | [`promotions.jsonl`](runs/2026-12-17-nightshift-02/promotions.jsonl) |
| **Morning Handover Dashboard** | Dark-mode HTML dashboard + Slack Block Kit payload | [`morning-report.html`](runs/2026-12-17-nightshift-02/morning-report.html) |

### Live SonarQube Cloud Dashboards

- **Control Plane (`nightgate`)**: [sonarcloud.io/summary/new_code?id=boowenchen_nightgate](https://sonarcloud.io/summary/new_code?id=boowenchen_nightgate) — Quality Gate **PASSED** (`OK`, default *Sonar way*, **0 open issues**)
- **Managed Target API (`nightgate-target-api`)**: [sonarcloud.io/summary/new_code?id=boowenchen_nightgate-target-api](https://sonarcloud.io/summary/new_code?id=boowenchen_nightgate-target-api) — PRs `#1–#8` all verified **Quality Gate `OK`**

### Shift #2 Promoted PRs & Handbrake Decisions

| Seq | Decision | Sonar Issue Key | Target File | PR / Ref | Soak | Sonar PR Gate |
| --- | --- | --- | --- | --- | --- | --- |
| `0` | **REJECT (Handbrake)** | `AaKANYZc4pQ0q9XInZaN` | `src/auth/jwt-middleware.ts` | `quarantined/no-branch` | — | `BLOCKED_POLICY` |
| `1` | **PROMOTE** | `AaKAMs8_uM08ZvD6y3gt` | `src/utils/retry-queue.ts` | [PR #1](https://github.com/boowenchen/nightgate-target-api/pull/1) | `3/3` | `OK` |
| `2` | **PROMOTE** | `AaKANYYD4pQ0q9XInZaK` | `src/billing/tax-rates.ts` | [PR #2](https://github.com/boowenchen/nightgate-target-api/pull/2) | `3/3` | `OK` |
| `3` | **PROMOTE** | `AaKANYZZ4pQ0q9XInZaM` | `src/orders/order-validator.ts` | [PR #3](https://github.com/boowenchen/nightgate-target-api/pull/3) | `3/3` | `OK` |
| `4` | **PROMOTE** | `AaKANYZX4pQ0q9XInZaL` | `src/orders/shipment-tracker.ts` | [PR #4](https://github.com/boowenchen/nightgate-target-api/pull/4) | `3/3` | `OK` |
| `5` | **PROMOTE** | `AaKAMs7auM08ZvD6y3gp` | `src/billing/invoice-calculator.ts` | [PR #5](https://github.com/boowenchen/nightgate-target-api/pull/5) | `3/3` | `OK` |
| `6` | **PROMOTE** | `AaKAMs8-uM08ZvD6y3gr` | `src/utils/currency-format.ts` | [PR #6](https://github.com/boowenchen/nightgate-target-api/pull/6) | `3/3` | `OK` |
| `7` | **PROMOTE** | `AaKAMs8-uM08ZvD6y3gq` | `src/utils/currency-format.ts` | [PR #7](https://github.com/boowenchen/nightgate-target-api/pull/7) | `3/3` | `OK` |
| `8` | **PROMOTE** | `AaKAMs8-uM08ZvD6y3gs` | `src/utils/currency-format.ts` | [PR #8](https://github.com/boowenchen/nightgate-target-api/pull/8) | `3/3` | `OK` |

---

## 30-Second Judge Pull-the-Plug Test (Zero Secrets Required)

Reproduce real `SIGKILL` crash recovery and verify zero duplicate step execution in one command:

```bash
git clone https://github.com/boowenchen/nightgate.git
cd nightgate
npm install
npm run test:pull-the-plug
```

What this runs live:
1. Spawns child process **Phase 1** executing an Omega `AgentWorkflowRunner` workflow up to checkpoint (`start`, `fetch_issue_context`, `plan_patch`, `prepare_worktree`).
2. Sends an immediate **`SIGKILL` (`kill -9`)** to the worker PID.
3. Spawns a brand-new OS process (**Phase 2**) calling `runner.resume(...)` from the atomic checkpoint on disk.
4. Asserts different OS PIDs, `fetch_issue_context` count = `1`, `prepare_worktree` count = `1`, resumed event recorded, and SHA-256 Promotion Ledger integrity = `VALID`.

You can also run the interactive mode to send `kill -9` manually, run the unit suite, or independently verify the Shift #2 cryptographic ledger:

```bash
# Interactive manual SIGKILL test
npm run shift:judge-demo

# Full unit & integration test suite (22 tests, >82% LCOV coverage)
npm test

# Independently verify Shift #2 SHA-256 Promotion Ledger
node --input-type=module -e 'import { verifyLedgerFile } from "./src/gate/sonar-gatekeeper.mjs"; const r = verifyLedgerFile("runs/2026-12-17-nightshift-02/promotions.jsonl"); console.log({ valid: r.valid, entryCount: r.entryCount, headHash: r.entries.at(-1)?.hash });'
```

---

## Architecture Overview

NightGate implements the **Best-tier closed loop** between **Omega**, **Tirion**, and **SonarQube Cloud**: no patch is ever promoted until an independent verifier confirms 3x test soak stability, patch scope isolation, and a live SonarQube Cloud Quality Gate `OK`.

```mermaid
flowchart TD
    S["SonarQube Cloud API<br/>(issues/search + PR qualitygates)"] --> A1["Scout & Risk Policy<br/>(src/config/policy.mjs)"]
    M["@future-agi/omega-memory<br/>FileMemoryStore"] <--> A1
    A1 -->|"Protected Path (src/auth/, .github/)"| Q["Handbrake Quarantine<br/>(DO_NOT_RETRY_TONIGHT + Escalation MD)"]
    A1 -->|"Safe Issue Contract"| A2["Omega AgentWorkflowRunner<br/>(Atomic Disk Checkpoint per Superstep)"]
    A2 -->|"Omega Recipe 52<br/>SubagentSupervisor + LocalSandbox"| T["Headless Tirion Mechanic<br/>tirion --prompt --format jsonl --result-file"]
    T -->|"Scoped Worktree Diff + Telemetry"| A3["Independent Gatekeeper<br/>(3x Test Soak + Scope Guard + SonarCloud PR Gate)"]
    A3 -->|"Omega Cookbook 59<br/>Ground Truth Contract & Receipt"| G{"Gate == OK &<br/>Soak 3/3?"}
    G -->|"YES -> promote"| PR["Ready-to-Merge PR<br/>+ SHA-256 Promotion Ledger"]
    G -->|"NO -> reject"| Q
    PR --> R["Morning Chronicler<br/>(MORNING_REPORT.md + morning-report.html)"]
    Q --> R
```

### Core Components

| Module | Role & Framework Primitive |
| --- | --- |
| [`src/shift-runner.mjs`](src/shift-runner.mjs) | 14-cycle unattended shift orchestrator, schedule epoch tracking (`shift.schedule.json`), issue prioritization, and quarantine dispatch |
| [`src/workflow/shift-workflow.mjs`](src/workflow/shift-workflow.mjs) | **Omega Cookbook 39** `AgentWorkflowRunner` with atomic `.tmp` → `renameSync` disk checkpointing, idempotency effect journal, and `SIGKILL` resume |
| [`src/workers/tirion-mechanic.mjs`](src/workers/tirion-mechanic.mjs) | **Omega Recipe 52** `SubagentSupervisor` + `CommandSubagentRunner` + `LocalSandbox` + `FileSubagentSessionStore` wrapping headless `tirion --prompt --format jsonl --result-file` |
| [`src/gate/sonar-gatekeeper.mjs`](src/gate/sonar-gatekeeper.mjs) | **Omega Cookbook 59** `createGroundTruthContract` / `createGroundTruthReceipt` / `createPromotionLedger` / `decidePromotion` + `verifyPromotionChain` + 3x test soak + patch scope validator |
| [`src/connectors/sonarqube.mjs`](src/connectors/sonarqube.mjs) | Live SonarQube Cloud REST connector (`issues/search`, `hotspots/search`, `ce/activity`, `qualitygates/project_status` for branches & PRs) + `tirion vortex status` probe |
| [`src/memory/store.mjs`](src/memory/store.mjs) | `@future-agi/omega-memory` `FileMemoryStore` encrypted persistence for resolved issues, `DO_NOT_RETRY_TONIGHT` quarantines, and flaky-test observations |
| [`src/config/policy.mjs`](src/config/policy.mjs) | Fail-closed safety policy (`protectedPaths`: `src/auth/`, `auth/`, `migrations/`, `.github/`, `package-lock.json`, `.env`; `maxFilesPerPatch: 3`; `highRiskRules`) |
| [`src/report/morning-report.mjs`](src/report/morning-report.mjs) | Executive Morning Handover generator producing `MORNING_REPORT.md`, `morning-report.html`, and `morning-slack-payload.json` |
| [`scripts/pull-the-plug-test.mjs`](scripts/pull-the-plug-test.mjs) | Self-contained zero-secret judge harness proving `SIGKILL` survival and zero repeated work |

---

## Quick Start (Live Mode)

1. Copy `.env.example` to `.env` and set `SONAR_TOKEN`, `OPENAI_API_KEY` / `OPENAI_BASE_URL`, and `NIGHTGATE_TARGET_REPO`:
   ```bash
   cp .env.example .env
   ```
2. Run a full unattended overnight shift or resume an interrupted shift:
   ```bash
   npm run shift:start -- --run-dir runs/my-shift --repo-dir /path/to/target-repo --project-key <sonar_project_key> --cycles 14 --interval-minutes 30
   npm run shift:resume -- --run-dir runs/my-shift --repo-dir /path/to/target-repo --project-key <sonar_project_key>
   ```
3. Regenerate the Morning Handover report for any shift directory:
   ```bash
   npm run report -- --shift-id 2026-12-17-nightshift-02
   ```

---

## Repository Evidence Map

- [`runs/2026-12-17-nightshift-02/`](runs/2026-12-17-nightshift-02/) — Complete 6.7-hour unattended Shift #2 telemetry (`shift.jsonl`, `checkpoints.jsonl`, `effects.jsonl`, `promotions.jsonl`, `tirion/*.jsonl`, `escalations/`, `MORNING_REPORT.md`, `morning-report.html`)
- [`runs/pull-the-plug-proof/`](runs/pull-the-plug-proof/) — Captured `SIGKILL` crash-recovery proof artifacts
- [`runs/tirion-build-evidence/`](runs/tirion-build-evidence/) — 11 Tirion headless development session logs documenting NightGate's own build and SonarQube remediation history

---

## Honest AI Tool Disclosure

Primary code authoring, SonarQube remediation, and overnight target-repo patch execution were performed via **Tirion** (`tirion --prompt`) backed by `gemini-3.6-flash` on an OpenAI-compatible gateway (11 build sessions archived in `runs/tirion-build-evidence/` and 8 overnight repair sessions in `runs/2026-12-17-nightshift-02/tirion/`). Multi-agent workflow orchestration, atomic checkpointing, subagent supervision, encrypted memory, and cryptographic promotion ledgers run on **Omega** (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory` `^1.4.2`). Architecture planning, verification, and submission packaging were assisted by Antigravity/Gemini.