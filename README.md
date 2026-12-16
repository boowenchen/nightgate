# NightGate

[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=boowenchen_nightgate&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=boowenchen_nightgate)

Autonomous Overnight Tech-Debt, Flaky-Test & Quality-Gate Repair Crew powered by Tirion, SonarQube Cloud, and Omega.

## 30-Second Judge Pull-the-Plug Test

```bash
git clone https://github.com/boowenchen/nightgate.git
cd nightgate
npm install
npm run test:pull-the-plug
```

## Architecture Overview

NightGate runs as a closed-loop repair crew using:
- **Best-tier Tirion Coding Worker** (`tirion --prompt`) backed by `gemini-3.6-flash` on an OpenAI-compatible gateway.
- **SonarQube Cloud** quality gate integration.
- **Omega Agentic Orchestration Framework**:
  - 4+1 specialized subagents
  - Omega Cookbook 39 atomic disk checkpointing & SIGKILL resume
  - Omega Recipe 52 `SubagentSupervisor`
  - `@future-agi/omega-memory` `FileMemoryStore` persistence & quarantine
  - Omega Cookbook 59 hash-chained Promotion Ledger

## Target Repository

- Managed target API repository: [boowenchen/nightgate-target-api](https://github.com/boowenchen/nightgate-target-api)

## Honest AI Tool Disclosure

Primary code authoring and overnight patch worker execution performed via **Tirion** (`tirion --prompt`) backed by `gemini-3.6-flash` on an OpenAI-compatible gateway. Workflow orchestration built on **Omega** (`@future-agi/omega-{core,sdk,memory}@1.4.2`). Architecture planning and verification assisted by Antigravity/Gemini.
