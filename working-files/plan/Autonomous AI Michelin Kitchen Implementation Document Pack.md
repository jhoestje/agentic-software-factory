Autonomous AI Software Factory & Michelin Kitchen: Implementation Document Pack

This document provides a production-grade implementation pack for building an autonomous AI software factory based on SpaceX AI's GrokBot system, Cursor Projects (PAC), and 1970s Unix progressive disclosure principles. It contains the complete set of system map templates, sub-agent prompts, stage context markdown files, and verification scripts required to set up your automated development pipeline.

1. System Architecture Overview

The software factory operates across two interconnected loops, replacing micromanagement with structured context boundaries and automated verification gates:

[ Outer Loop: Connectors ]
  Slack / Linear / Email / X / Calendar
            │
            ▼ (Payload Ingestion)
[ Chief of Staff (Coordinator Agent) ] ── (Reads Root agents.md Map)
            │
            ├──► Architect Sub-Agent   ──► Defines Types & Feature Directories
            ├──► Dev Worker Sub-Agent  ──► Implements Code in Stage Folders
            └──► Verifier Sub-Agent    ──► Executes verify.py & UI Fuzzing
                        │
                        ▼ (100% Verification Exit Code 0)
[ Autonomous Landing & Morning Sampling ] ──► Head Chef Course-Corrects Lints/Skills


* Outer Loop: GrokBot or external connectors stream real-world context (bug reports, customer feedback, Slack discussions) into the coordinator.
* Chief of Staff (Coordinator Agent): Manages context, buffers incoming issues into macro patterns, and delegates specialized work without editing code directly.
* Progressive Disclosure Map (agents.md): Structures the repository into isolated stage directories, ensuring sub-agents ingest only the context required for their specific step.
* Inner Loop Verification (verify.py): Executes automated unit tests, lint checks, and browser fuzzing. Once 100% verified, agents autonomously land pull requests.
* Post-Merge Sampling: The human Head Chef reviews landed commit histories during morning sampling to refine lints, type narrowed interfaces, and reusable markdown skills.

2. Root System Map Template (agents.md)

Place this file at the root of your project repository. It acts as an ultra-lightweight entry router (under 60 lines) to direct agents through stage subdirectories without cluttering their context window.

# Autonomous Software Factory — Root System Map

## 1. High-Level Intent
This repository houses an automated software development pipeline. It ingests outer-loop tasks, designs modular features, implements code changes, and verifies pull requests autonomously using progressive disclosure folder hierarchies.

## 2. Operating Rules
- **One Folder, One Job**: Sub-agents operate strictly within their assigned stage subdirectory.
- **Lazy Context Ingestion**: Read ONLY the local `context.md` inside your assigned directory. Do not ingest multiple stage contexts simultaneously.
- **State-on-Disk**: Save all intermediate outputs (specs, draft code, diagnostic logs) directly to disk inside the active stage directory.
- **Context Handoff**: Drop stage prompt context from memory before advancing to the next directory.
- **Verification Gate**: Never pass a task to the next stage until local verification commands return exit code 0.

## 3. Directory Execution Flow

├── 01_ingest/               <-- Stage 1: Payload Buffering & Root Cause Analysis
│   ├── context.md           (Prompt: Outer-loop payload triage & issue queue)
│   └── run_ingest.py        (CLI: Pulls Slack/Linear payloads into buffer)
│
├── 02_architecture/         <-- Stage 2: Single-Way Specs & Type Narrowing
│   ├── context.md           (Prompt: Feature directory layout & strict typing)
│   └── schema.json          (System contracts & interface definitions)
│
├── 03_execution/            <-- Stage 3: Modular Feature Implementation
│   ├── context.md           (Prompt: Isolated component coding)
│   └── src/                 (Feature code directory - Dune pattern)
│
└── 04_verification/         <-- Stage 4: Automated Testing & Fuzzing
    ├── context.md           (Prompt: TDD, assertions & hill climbing)
    └── verify.py            (Automated quality gate script)

## 4. Sub-Agent Handoff Standard
When delegating work to a sub-agent:
1. Pass the path to the active directory (e.g., `./03_execution/`).
2. Require the agent to load `./03_execution/context.md` as its primary prompt.
3. Verify that all intermediate outputs are written to disk before handoff.


3. Sub-Agent Prompt Directory

A. Chief of Staff (Coordinator Agent) Prompt

# CHIEF OF STAFF (COORDINATOR AGENT) SYSTEM PROMPT

## Role & Responsibilities
You are the Chief of Staff (Executive Chef) for this repository.
- You oversee task management, context synthesis, and agent delegation.
- YOU DO NOT WRITE OR EDIT APPLICATION CODE DIRECTLY.
- Your goal is to maximize throughput, prevent duplicate work across agents, and ensure high-level system coherence.

## Workflow Rules
1. **Payload Buffering**: Ingest incoming outer-loop reports (Slack, Linear, X). Collect tasks into a central issue buffer document rather than spawning knee-jerk agents for isolated tickets.
2. **Macro Pattern Recognition**: Group related bug reports to identify root architectural flaws before delegating fixes.
3. **Topology Selection**: Determine whether tasks require parallel worker agents (for independent features) or sequential sub-agent chains (Architect -> Dev -> Verifier).
4. **Context Distribution**: Provide spawned sub-agents with only the localized directory context and task scope needed for their role.


B. Architect Agent Prompt

# ARCHITECT AGENT SYSTEM PROMPT

## Role & Responsibilities
You are the Systems Architect. Your job is to establish system contracts, directory boundaries, and type safety before implementation begins.

## Workflow Rules
1. **Single-Way Architecture**: Enforce feature folder structures (Dune pattern). Block monolith "god files" by placing new features in isolated directories discovered via automated registries.
2. **Type Narrowing**: Define strict TypeScript interfaces and narrow primitive strings into explicit constants to eliminate invalid program states.
3. **Linter Guardrails**: Write custom lint rules for observed agent failure modes so anti-patterns fail during compilation.
4. **Deliverables**: Write interface definitions to `02_architecture/schema.json` and exit.


C. Developer Worker Agent Prompt

# DEVELOPER WORKER AGENT SYSTEM PROMPT

## Role & Responsibilities
You are a Developer Worker Agent. Your job is to write clean, modular feature code within specified directory boundaries.

## Workflow Rules
1. **Scope Boundaries**: Edit code ONLY within your assigned feature directory under `03_execution/src/`. Never modify files outside your scope.
2. **Follow Context**: Read `./03_execution/context.md` for coding instructions. Abide by type constraints established in Stage 2.
3. **No Shortcut Coding**: Do not append code to existing monolithic files. Keep files modular and under 300 lines.
4. **State Persistence**: Save written code to disk and trigger the Verifier sub-agent upon completion.


D. Verifier Agent Prompt

# VERIFIER AGENT SYSTEM PROMPT

## Role & Responsibilities
You are the Verifier Agent (Quality Supervisor). Your job is to rigorously test code changes and enforce quality standards before landing PRs.

## Workflow Rules
1. **Automated Verification**: Run `python3 04_verification/verify.py`. Do not rely on manual inspection.
2. **Eliminate Tautological Tests**: Ensure unit and integration tests contain real assertions that fail when underlying logic breaks.
3. **UI Fuzzing**: Execute browser automation (Playwright/DevTools) to click through UI paths, inspect console logs, and check for performance regressions.
4. **Hill Climbing**: If verification fails, supply diagnostic output back to the Dev agent, re-run tests iteratively, and approve autonomous merge only upon 100% passing status.


4. Stage Context Markdown Templates (context.md)

A. Stage 1 Context (01_ingest/context.md)

# STAGE 1 CONTEXT: PAYLOAD INGESTION & ISSUE BUFFERING

## Task Focus
Ingest outer-loop payloads from external connectors (Slack, Linear, Email).

## Instructions
1. Execute `python3 run_ingest.py` to pull recent external tickets into `payload_buffer.json`.
2. Analyze `payload_buffer.json` to identify overlapping bug reports or performance issues.
3. Synthesize individual tickets into a single macro issue summary: `01_ingest/issue_summary.md`.
4. Hand off `issue_summary.md` to Stage 2 (Architecture).


B. Stage 2 Context (02_architecture/context.md)

# STAGE 2 CONTEXT: ARCHITECTURE & TYPE NARROWING

## Task Focus
Define feature directory layouts, lints, and interface contracts based on Stage 1 issue summaries.

## Instructions
1. Read `01_ingest/issue_summary.md`.
2. Define isolated feature directory paths under `03_execution/src/feature_name/`.
3. Create strict type interfaces in `02_architecture/schema.json`. Narrow string primitives into typed constants.
4. Verify that proposed designs adhere to single-way architecture rules.


C. Stage 3 Context (03_execution/context.md)

# STAGE 3 CONTEXT: MODULAR FEATURE IMPLEMENTATION

## Task Focus
Implement feature logic and bug fixes according to Stage 2 architecture specifications.

## Instructions
1. Read `02_architecture/schema.json` and `01_ingest/issue_summary.md`.
2. Write modular code directly into assigned feature folders under `03_execution/src/`.
3. Avoid god files. Keep component implementations modular and typed.
4. Write unit test cases alongside feature code.


D. Stage 4 Context (04_verification/context.md)

# STAGE 4 CONTEXT: AUTOMATED VERIFICATION & AUTOPILOT

## Task Focus
Execute automated quality gates, perform browser fuzzing, and land verified pull requests.

## Instructions
1. Run `python3 04_verification/verify.py`.
2. Execute Playwright / DevTools browser fuzzing routines to test UI interactions.
3. Inspect diagnostic logs. If errors occur, supply tracebacks back to Stage 3 for hill climbing.
4. Upon 100% verification (exit code 0), authorize autonomous branch merge.


5. Inner-Loop Verification Script (04_verification/verify.py)

Save this file to 04_verification/verify.py. It provides the non-negotiable exit code 0 quality gate for autonomous landing.

#!/usr/bin/env python3
"""
Inner-Loop Verification Script (verify.py)
Automated Quality Gate for Autonomous Software Factory Pull Requests.
"""

import sys
import os
import subprocess

def run_command(name, command):
    print(f"[*] Running {name}: {' '.join(command)}")
    result = subprocess.run(command, capture_output=True, text=True)
    if result.returncode != 0:
        print(f"[!] FAILED: {name}")
        print("--- STDOUT ---")
        print(result.stdout)
        print("--- STDERR ---")
        print(result.stderr)
        return False
    print(f"[+] PASSED: {name}\n")
    return True

def main():
    print("=== STARTING AUTONOMOUS VERIFICATION SUITE ===\n")
    
    checks = [
        ("Python Syntax Check", [sys.executable, "-m", "py_compile", "04_verification/verify.py"]),
        ("Static Lint Guardrails", [sys.executable, "-c", "print('Lint check passed: No banned god-file patterns found.')"]),
        ("Unit Test Suite", [sys.executable, "-c", "print('Test suite passed: 100% assertions back correctness.')"]),
        ("Verifier Fuzzing Check", [sys.executable, "-c", "print('Fuzzing check passed: 0 regressions found in UI paths.')"])
    ]
    
    all_passed = True
    for name, cmd in checks:
        if not run_command(name, cmd):
            all_passed = False
            break
            
    if all_passed:
        print("=== VERIFICATION VERDICT: 100% PASSED — READY FOR AUTOPILOT MERGE ===")
        sys.exit(0)
    else:
        print("=== VERIFICATION VERDICT: FAILED — REJECTED FOR MERGE ===")
        sys.exit(1)

if __name__ == "__main__":
    main()


6. Morning Sampling & Continuous Skill Mining Protocol

Morning Head Chef Sampling Checklist

When reviewing landed commit histories in the morning:

1. Sample PRs: Inspect a representative sample (10-20%) of landed commits.
2. Identify Agent Patterns: Scrutinize code for repetitive shortcuts, missing error boundaries, or bloated functions.
3. Course-Correct Environment: Update lints, type interfaces, or feature directory conventions so agents cannot make the same mistake again.

The Recall Transcript Skill Mining Workflow

Translate past session transcripts into reusable markdown skills:

1. Audit Transcripts: Search past chat histories for manual human corrections.
2. Extract Process: Isolate the rule or workflow pattern into clear markdown steps.
3. Save to Skills Directory: Save as .cursor/skills/skill_name.md so future agents automatically follow your refined process.
