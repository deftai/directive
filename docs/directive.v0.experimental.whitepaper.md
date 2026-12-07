# directive.v0.experimental: A Full-Lifecycle Engineering Practice Layer for AI Coding Agents

**White Paper — v0.132.7**  
**Repository:** `deftai/directive` (referred to herein as **`directive.v0.experimental`**)  
**Date:** December 2026

---

## TL;DR

AI coding agents can now write, refactor, and test production code across an entire repository—but without structured guardrails, they behave like brilliant interns with amnesia and root access. They edit files outside scope, skip acceptance checks, approve their own plans, lose institutional decisions between sessions, and fall for prompt-injection traps hidden in untrusted GitHub issues.

**`directive.v0.experimental`** is Deft's comprehensive, self-dogfooded **engineering practice layer** for AI-assisted software development. Installed into any Git repository via a two-package npm launcher, it governs the entire delivery lifecycle—from requirements interviews, triage, and multi-model design critiques to structured specifications (`xBRIEF`), isolated parallel swarm execution, acceptance-criteria verification, Pull Request merge readiness, and rollback-capable releases—across **Claude Code, Cursor, Codex, and Grok Build**.

Battle-tested across **132+ releases**, **2,199 completed work units**, **134 core domain modules**, **27 Agent Skills**, **17 normative contracts**, **17 engineering strategies**, and **1,751 automated test suites**, `directive.v0.experimental` proved what it takes to keep AI coding agents honest in production—and directly produced the architectural insights powering Deft's modular next-generation stack (**Duran**, **Directive 2.0**, **Design-Arc**, **Accretive**, and **BODE**).

---

## 1. The Business Problem

### The Governance Gap in AI-Accelerated Engineering

Enterprise software teams are rapidly adopting AI coding tools, yet most organizations hit the same wall within 90 days: **velocity rises, while predictability, security, and architectural coherence collapse.**

1. **Unplanned edits and scope creep:** Without hard boundaries, an AI agent asked to fix a minor bug routinely refactors unrelated modules, modifies tests to make them pass, or edits protected configuration files.
2. **Ephemeral memory and "context rot":** Important product constraints, trade-offs, and compliance requirements live in transient chat transcripts. When a session compacts or a new engineer opens a fresh agent session, those decisions vanish.
3. **Weak enforcement of prose rules:** Teams paste guidelines into `AGENTS.md` or `.cursorrules` and hope models obey. Under long sessions or cheaper models, prose rules are routinely ignored or rationalized away.
4. **Security and prompt-injection exposure:** Coding agents read untrusted external text (GitHub issues, PR comments, third-party docs) while holding write access to source code and shell terminals—creating a new attack surface for **agent traps** *(malicious instructions hidden inside issue text that trick an agent into running unauthorized commands or weakening security checks)*.
5. **Fragmented multi-tool teams:** Real engineering teams rarely use a single AI host. One developer uses Claude Code, another uses Cursor, a third uses Codex or Grok Build. Governance that only works inside one vendor's IDE leaves gaps everywhere else.

### Market Opportunity: TAM / SAM / SOM

`directive.v0.experimental` addresses the **AI Software Delivery Governance & Agent Practice Layer** market—sitting directly above AI coding hosts and below enterprise CI/CD.

| Tier | Estimated Size | Definition & Basis |
|---|---|---|
| **TAM** (Total Addressable Market) | **~$42B** | Global DevOps, software delivery lifecycle (SDLC) automation, application security/quality governance, and AI coding assistant spend across ~30M+ professional developers worldwide. |
| **SAM** (Serviceable Available Market) | **~$9.5B** | Mid-market and enterprise engineering organizations (~10M+ seats) adopting AI coding agents in multi-contributor Git repositories that require auditable specifications, enforceable safety hooks, and release governance (~$85–$110/seat/yr). |
| **SOM** (Serviceable Obtainable Market, 3–5 yr) | **$250M–$500M** | Regulated and high-velocity multi-harness engineering teams standardizing on repo-native, auditable AI delivery frameworks (capturing ~3%–5% of SAM, expanding into compliance-ready SOC 2 / ISO 27001 / HIPAA automation). |

### Comparable & Relevant Exits and Benchmarks

- **GitHub → Microsoft ($7.5B, 2018)** and **GitLab (~$8B–$11B public market benchmark):** Proved that owning the end-to-end software delivery control plane creates durable, high-retention enterprise value.
- **HashiCorp → IBM ($6.4B, 2024):** Demonstrated that a vendor-neutral **workflow and policy-as-code layer** spanning heterogeneous underlying tools commands massive strategic value.
- **Snyk ($7.4B peak valuation)** and **SonarSource ($4.7B valuation):** Validated enterprise budgets for developer-first security and quality gates integrated directly into daily workflows.
- **Cursor / Anysphere ($9B+ valuation, 2025)** and **Windsurf / Codeium (~$3B acquisition discussions, 2025):** Proved AI coding hosts are a generational platform shift—creating immediate pull-through demand for an independent **practice and governance layer** that works across all of them.

---

## 2. What `directive.v0.experimental` Is

`directive.v0.experimental` is **a practice layer for a repository, not a coding host or an app builder.** It installs standards, structured planning files, deterministic CLI automation, and active host hooks into any Git repository so AI agents follow repeatable engineering discipline.

### Key Concepts in Plain English

- **Practice Layer:** The shared set of rules, workflows, templates, and automated checks that govern *how* software is planned, built, reviewed, and released—independent of which AI model or editor is typing the code.
- **Coding Host (Harness):** The AI tool running on a developer's machine—specifically **Claude Code**, **Cursor**, **Codex**, and **Grok Build**.
- **OVPR (One-Version-Per-Repo):** A two-package installation model. Developers install one lightweight global launcher (`@deftai/directive`) once per machine, while each repository pins its own exact `@deftai/directive-runtime` version in `package.json`. Different repos never clash over framework versions.
- **xBRIEF / vBRIEF:** Machine-readable JSON specification files stored right inside the Git repository (`xbrief/`). They act as the single source of truth for what is being built, why, and what acceptance criteria must pass. Human-readable files like `PRD.md`, `SPECIFICATION.md`, and `ROADMAP.md` are automatically rendered from them so docs never go stale.
- **Host Hooks:** Automated checkpoints wired into the AI coding host that intercept risky actions *before* they execute—for example, blocking code edits when no approved work brief is active, or preventing edits outside the declared file boundary.
- **Path-Write-Fence:** A security guardrail that restricts an agent to editing only files authorized for its active work unit, blocking accidental or malicious writes to unrelated paths or symlinks.
- **Human-Origin Authorization & Kill-Switch:** Rules ensuring that high-impact actions (like overriding a gate, closing protected issues, or triggering an emergency kill-switch) can only be minted by a human operator—never self-authorized by an AI agent.
- **Design-Critique Arc:** A structured, multi-model pre-code review loop where isolated critics evaluate a design on a GitHub issue before implementation begins.
- **Swarm Execution:** Coordinating multiple isolated **Git worktrees** *(separate working folders for different branches in the same repository)* so multiple tasks can be built, verified, and prepared for Pull Requests in parallel without stepping on each other.
- **`verify-ac` (Acceptance Criteria Verification):** An automated gate that walks every required acceptance criterion in a brief and verifies concrete test or runtime evidence before a task can be marked done.

### Feature Inventory at a Glance

`directive.v0.experimental` is unusually broad and deeply engineered—built across **5 TypeScript packages** (`cli`, `content`, `core`, `runtime`, `types`) totaling **3,271 TypeScript files** and **1,751 automated test files**:

- **27 Specialized Agent Skills:** Including `setup`, `interview`, `triage`, `design-critique`, `xbrief`, `decompose`, `gh-arch`, `gh-slice`, `build`, `debug`, `swarm`, `pre-pr`, `review-cycle`, `release`, `refinement`, `spec-reconstruct`, `issue-eval`, `portfolio-priority`, `product-signal`, `cost`, `probe`, `sync`, `feedback`, `glossary`, `tutorial`, `article-review`, and `write-skill`.
- **17 Normative Contracts:** Covering `agent-hook-readiness`, `boundary-maps`, `closed-verb-authz`, `design-critique`, `deterministic-questions`, `escalation`, `finish-loop`, `hierarchy`, `host-lifecycle-duties`, `human-origin-authz`, `intent-ceiling`, `issue-eval`, `path-write-fence`, `runtime-authority`, `scm-readiness`, `test-boundary`, and `deposit-required-paths`.
- **17 Engineering Strategies:** Adapting the workflow to project style—`interview`, `bdd` *(Behavior-Driven Development)*, `brownfield`, `design-thinking`, `discuss`, `enterprise`, `map`, `probe`, `rapid`, `research`, `roadmap`, `speckit`, `yolo`, `artifact-guards`, and `emit-hints`.
- **134 Core Domain Modules:** Spanning local GitHub issue caching, WIP *(Work-In-Progress)* caps, staleness detection, preflight diagnostics (`doctor`), PR merge-readiness & merge-queue monitoring, coverage hotspot tracking, release bumping/publishing, and verified rollback.

---

## 3. Why `directive.v0.experimental` Exists

Most AI agent frameworks start from theory and break on day two in a real production repository. `directive.v0.experimental` took the opposite path: **relentless self-dogfooding**.

Every feature, bug fix, security hardening pass, and release of Directive itself was built *using* Directive—generating **2,199 completed work units** and **132+ releases**. That real-world crucible uncovered classes of failure modes that virtually no prompt-only tool addresses:

1. **Agent-trap & symlink defenses:** Untrusted GitHub issue bodies can contain embedded instructions or path-traversal attempts; `directive.v0.experimental` codified instruction hierarchy, `human-origin-authz`, and symlink-escape protections.
2. **Deterministic verification over self-reporting:** Agents frequently claim "all tests pass" while skipping edge cases or weakening assertions; `verify-ac`, `test-boundary`, and `pre-pr-controller` require machine-checkable evidence.
3. **Multi-host parity:** Maintaining consistent behavior across Claude Code, Cursor, Codex, and Grok Build—including Windows PowerShell shim quirks, long paths, and subprocess hangs—forced real cross-platform engineering.
4. **Honest measurement of architectural weight:** Growing to 134 core modules proved *both* what is essential for trustworthy AI engineering *and* where a monolithic framework becomes too heavy to maintain as one unit.

---

## 4. How It Works

### Five-Layer System Architecture (Custom Graphic)

![directive.v0.experimental Architecture](./assets/directive.v0.experimental-architecture.svg)

### End-to-End Delivery Lifecycle

```mermaid
flowchart LR
    A["Session Start &<br/>Preflight Doctor"] --> B["Triage &<br/>Interview"]
    B --> C["Design-Critique<br/>(Arc)"]
    C --> D["xBRIEF Spec<br/>Activation"]
    D --> E["Guarded Build /<br/>Swarm Worktrees"]
    E --> F["verify-ac &<br/>Pre-PR Gate"]
    F --> G["Review Cycle &<br/>Merge Queue"]
    G --> H["Release Publish<br/>& Rollback Ready"]
    H -. "Feedback &<br/>Lessons Learned" .-> B
```

### Runtime Security & Hook Enforcement

Whenever an AI agent attempts a write or high-impact command, the host hook routes through Directive's deterministic guardrails before anything changes:

```mermaid
sequenceDiagram
    participant U as Human Operator
    participant H as Coding Host (Claude/Cursor/Codex/Grok)
    participant K as Directive Host Hook
    participant E as Core Policy & Authz Engine
    participant R as Git Repo / GitHub

    U->>H: Request feature or bug fix
    H->>K: Attempt file edit or sensitive verb
    K->>E: Check active xBRIEF + path-write-fence + authz
    alt Missing active brief or outside fence
        E-->>K: DENY (reason + exact recovery command)
        K-->>H: Blocked before write — activate brief first
    else Human-origin action required (e.g. kill-switch / override)
        E-->>K: REQUIRE HUMAN MINT
        K-->>U: Prompt operator for explicit confirmation
    else Authorized & within scope
        E-->>K: ALLOW
        K->>R: Execute write in isolated worktree
    end
```

### From Monolithic R&D Proof to Modular Next-Generation Stack

One of `directive.v0.experimental`'s most valuable outputs is clarity on how to decompose a massive AI practice layer into clean, independent building blocks:

```mermaid
flowchart TD
    D0["directive.v0.experimental<br/>(v0.132.7 · 134 Core Modules · 2,199 Completed Briefs)"]

    D0 -->|"Extracts multi-model<br/>pre-code critique"| DA["deftai/design-arc<br/>(Pure Verin · GitHub Issue Ledger)"]
    D0 -->|"Extracts tamper-evident<br/>statechart & journal kernel"| DU["deftai/duran<br/>(Reusable Agent Workflow Platform)"]
    D0 -->|"Rebuilds thin, modular<br/>delivery practice layer"| D2["deftai/directive2<br/>(Directive 2.0 on Duran + Accretive)"]
    D0 -->|"Adds git-native unit economics<br/>to stop prompt/feature bloat"| AC["deftai/accretive<br/>(Bets, Scorecards & Tombstones)"]
    D0 -->|"Replaces 1-call-per-turn loops<br/>with typed policy-gated cells"| BO["deftai/bode<br/>(Governed Code-Mode Runtime)"]
```

---

## 5. Comparison to Alternatives

| Capability | **`directive.v0.experimental`** | Plain `AGENTS.md` / `.cursorrules` | Prompt-Only Frameworks (Spec-Kit, BMAD) | Autonomous AI Engineers (Devin, etc.) | CI-Only Gates (SonarQube, GitHub Actions) |
|---|---|---|---|---|---|
| **Lifecycle coverage** | **Full SDLC** (intake, critique, spec, build, swarm, PR, release) | Coding style hints only | Planning + prompting | Hosted coding sandbox | Post-push checks only |
| **Active guardrail enforcement** | **Host hooks + deterministic TS engine** (`path-write-fence`, `authz`) | None (prose only) | Minimal / prompt-driven | Vendor-controlled | Too late (after code is pushed) |
| **Persistent structured memory** | **Git-native `xBRIEF` / `vBRIEF`** (auto-renders PRD/Spec/Roadmap) | Manual static docs | Markdown files (no strict schema) | Proprietary platform state | None |
| **Multi-host support** | **4 hosts** (Claude Code, Cursor, Codex, Grok Build) | Per-host fragmented files | Partial | Single proprietary host | Host-agnostic |
| **Pre-code multi-model critique** | **Built-in Design-Critique Arc** | None | None | Single-vendor model | None |
| **Security against agent traps** | **Explicit** (`human-origin-authz`, `closed-verb-authz`, symlink checks) | None | None | Opaque | Code SAST only (not agent runtime) |
| **Complexity / footprint** | **High** (134 core modules; driving modular spin-outs) | Very low | Low–medium | SaaS black box | Medium |

---

## 6. End Goal & How Far Along It Is

### End Goal
Turn unpredictable, chat-driven AI coding into a **repeatable, auditable, security-hardened engineering discipline** that works across every developer's preferred AI host—without sacrificing the speed that makes AI agents valuable.

### How Far Along `directive.v0.experimental` Is Today

`directive.v0.experimental` is **feature-complete as a full-scale experimental proof of concept** and has been heavily proven in live production dogfooding:

| Dimension | Current Maturity | Evidence |
|---|---|---|
| **TypeScript Engine & OVPR Packaging** | **Production-tested** | v0.132.7+, 5 packages, 3,271 TS files, 1,751 automated test files, legacy Python/Go installers retired. |
| **Multi-Host Integration** | **Operational** | Active wiring, slash commands, and hooks for Claude Code, Cursor, Codex, and Grok Build (macOS, Linux, Windows). |
| **Spec-First & Lifecycle Automation** | **Proven at scale** | 2,199 completed `xBRIEF` work units; automated `PRD.md`, `SPECIFICATION.md`, and `ROADMAP.md` generation. |
| **Security & Authorization Gates** | **Battle-hardened** | `path-write-fence`, `human-origin-authz`, `closed-verb-authz`, symlink escape fixes, and human-minted kill-switch. |
| **Pre-Code Multi-Model Critique** | **Proven & spinning out** | 22 dedicated `design-critique` modules proven in live arcs; now extracting into standalone `deftai/design-arc`. |
| **Enterprise Compliance Packs** | **Proposed / Scoped** | Roadmap scopes `#95`–`#100` defined for SOC 2, ISO 27001, HIPAA, and automated compliance evidence hooks. |

**Honest architectural takeaway:** `directive.v0.experimental` succeeded so thoroughly at discovering edge cases that it outgrew a monolithic repository. Rather than continuing to add weight to v0, its proven capabilities are being graduated into lean, composable, formally verifiable successors.

---

## 7. What's Upcoming

As `directive.v0.experimental` transitions from active monolith to reference blueprint, its roadmap splits into four focused tracks:

1. **Standalone `deftai/design-arc`:** Extracting the multi-model Design-Critique Arc and subscription CLI setup playbooks into a pure-Verin, harness-agnostic tool where the GitHub issue is the design ledger.
2. **Thin `deftai/directive2` (Directive 2.0) on `deftai/duran`:** Rebuilding the core delivery practice layer as a slim, modular system on top of Duran's hash-chained journal and statechart referee—eliminating monolithic contract bloat while preserving 1-story-1-PR discipline.
3. **Unit-Economics Governance via `deftai/accretive`:** Requiring every new prompt rule, hook, or workflow feature to prove measurable lift before graduating to default-on—preventing the rule accumulation experienced in v0.
4. **Enterprise Compliance & External Tracker Bridges:** Carrying forward the scoped compliance templates (SOC 2, ISO 27001, HIPAA evidence collection) and MCP-based tracker integrations (GitHub Issues, Jira, Asana) into the modular v2 architecture.

---

## 8. Summary

**`directive.v0.experimental`** is one of the most battle-tested, feature-rich AI engineering practice layers built to date. Across **132+ releases**, **134 core modules**, **27 skills**, **17 contracts**, **1,751 test suites**, and **2,199 completed work units**, it answered a foundational question for the AI era: *how do you give autonomous coding agents real speed without surrendering engineering rigor, security, or institutional memory?*

Even as Deft graduates its individual subsystems into leaner, standalone successors like **Design-Arc**, **Duran**, and **Directive 2.0**, `directive.v0.experimental` stands as the proven operational blueprint that discovered the hard problems—and solved them in production.
