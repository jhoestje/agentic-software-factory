Building Your Autonomous AI Michelin Software Kitchen: A Step-by-Step Practitioner's Blueprint

Transitioning from micro-managing a single AI coding assistant to orchestrating an autonomous team of AI agents requires a complete fundamental shift in software architecture and management philosophy. As demonstrated by Poteto, an engineer at Cursor and SpaceX AI (formerly on the Meta React team) and creator of the popular pstack agent skill library, scaling development velocity to shipping thousands of pull requests per month cannot be achieved by sitting in front of a chat window. Instead, high-throughput autonomous software development relies on building a constrained operating environment, implementing rigorous automated verification, utilizing 1970s Unix directory principles for context management, and connecting external triggers to cloud-based coordinator agents.

This blueprint synthesizes the core principles of SpaceX AI's GrokBot system, the pstack skill architecture, and the Interpretable Context Methodology (ICM) into a step-by-step implementation guide for developers looking to build their own autonomous coding pipelines.

1. Architectural Foundations: Michelin Kitchen vs. Software Factory

Scaling AI code output requires stepping away from traditional developer workflows and re-evaluating how software projects organize context, control, and quality assurance.

The Mindset Shift: From Meat Proxy to Michelin Star Head Chef

Most engineers begin using AI coding tools as a solo home cook. In a standard setup, the developer acts as a manual meat proxy—initiating single chat sessions, manually running terminal commands, copy-pasting error tracebacks back into the prompt, inspecting DevTools flame graphs, and hand-testing every code change. This approach creates an immediate human bottleneck.

To scale output, developers must climb the Trust Ladder and adopt the mindset of a Michelin Star Head Chef:

* Michelin Kitchen Over Industrial Factory: While the term "software factory" implies automated volume, the "Michelin Kitchen" metaphor emphasizes craft, rigor, and meticulous standard operating procedures. A head chef like Gordon Ramsay does not cook every meal individually. Instead, the chef designs recipes, establishes prep stations, enforces strict culinary rules, and supervises kitchen operations.
* Context, Not Control: Drawing from Netflix's core management philosophy—context, not control—the head chef avoids micromanagement. Instead of driving outcomes through rigid control, the chef equips kitchen staff with comprehensive context, standardized tools, and self-sufficient workflows.
* Post-Merge Sampling Over Pre-Merge Blocking: Inspecting every single dish before it leaves the kitchen line creates massive operational queues. At scale, the chef shifts from blocking pre-merge reviews to sampling completed work post-landing, using observed flaws to refine the kitchen system.

Core Philosophy: The primary bottleneck in AI-assisted development is no longer LLM model intelligence; it is human intent transfer, context bloat, and developer micromanagement. Your role as an engineer is to design the codebase environment, enforce verification guardrails, and let agents work autonomously.

The 1970s Unix Philosophy: Simple Directories Over Opaque Frameworks

A critical insight from the Interpretable Context Methodology (ICM) is that autonomous agents perform best when guided by simple, transparent file systems rooted in 1970s Unix principles rather than heavy, opaque agent orchestration frameworks.

* One Folder, One Job: Directories should be organized cleanly by responsibility. Splitting complex systems into isolated subdirectories provides clear separation of concerns that both humans and LLMs can easily navigate.
* Human-and-Machine Readable Plain Text: Storing context, tools, and workflows in standard Markdown, YAML, and JSON allows deterministic CLI scripts to validate links, check file structures, and parse task states without spending model tokens.
* Interpretable Context Structures: Simple file paths allow agents to discover tools and skills through standard file system inspection rather than complex, hardcoded API frameworks.

2. Phase 1 — Sharpening Your Knives: Building a Constrained Codebase Environment

AI agents will naturally take shortcuts, append modifications to massive monolith files, or introduce inconsistent abstractions if the repository allows it. Before deploying autonomous agents, you must structure your codebase so that writing bad code is virtually impossible.

Enforcing Single-Way Architecture & Feature Directories

To guide agents effectively, establish strict conventions that enforce a single canonical way to implement features across the codebase:

1. Eliminate God Files (The Dune Pattern): Avoid monolithic files. Early prototypes of SpaceX AI's GrokBot contained 10,000-line "god files" that severely degraded model performance. To solve this, SpaceX AI developed an internal framework called Dune (their internal equivalent of Next.js for Electron applications). Dune mandates that every feature resides in its own isolated directory and is automatically registered via a codebase crawler.
2. Strict Type Narrowing: Leverage strong type systems like TypeScript to narrow broad string or object types into strict union constants. Narrow types constrain the decision space, preventing agents from introducing invalid states.
3. Compiler-Enforced Linting: Implement aggressive linter rules that hard-block prohibited code patterns during build execution.

Turning Observed Agent Failures into Permanent Guardrails

Whenever you observe an agent making a mistake or taking a bad shortcut during development, do not simply fix the code manually. Treat the mistake as a signal to improve the environment:

* Convert Errors to Lint Rules: Can the bad pattern be detected and blocked by a custom linter rule?
* Enforce Structural Boundaries: Can the directory structure be reorganized so the agent stumbles directly into the correct implementation pattern?
* Refine Type Systems: Can type definitions be narrowed to make the error a compile-time failure?

Environmental Guardrail	Traditional Development Purpose	Michelin AI Kitchen Purpose
Feature Directories (Dune Architecture)	Organizes codebase for human maintainability.	Isolates context, prevents god files, and enforces single-responsibility boundaries.
Strict Type Narrowing	Catches typos and missing object properties.	Eliminates invalid program states and narrows LLM decision space.
Custom Compiler Lints	Standardizes team formatting and syntax.	Hard-blocks agents from repeating observed anti-patterns and shortcuts.
Unix Directory Isolation	Structure repository files logically.	Enables progressive disclosure and clean context retrieval for agents.

3. Phase 2 — Giving Agents Hands and Eyes: Implementing Verification Loops

According to Poteto, the single most essential skill in any agent system is verification. Without verification, developers remain trapped as manual proxies testing code on behalf of the agent.

The Mechanics of Verification Loops

A verification loop provides an agent with "hands and eyes"—allowing it to execute code, interact with application interfaces, inspect diagnostic logs, run test suites, and evaluate results independently.

* Test-Driven Execution (TDD): Fast, reliable unit and integration test suites allow agents to verify code correctness autonomously after every edit.
* Eliminating Tautological Tests: Agents frequently write tautological tests—useless tests designed to pass regardless of underlying code validity. Verification skills must explicitly require assertion-backed tests that fail when functionality is broken.
* Browser & UI Automation: Integrate browser automation tools (such as Playwright, Puppeteer, or Chrome DevTools Protocol harnesses) into verification skills so agents can visually click around, inspect DOM elements, check flame graphs, and detect UI regressions.

Self-Correction via Hill Climbing

With robust verification tools attached, agents can execute hill climbing loops. In a hill climbing loop, the agent evaluates its code against diagnostic scripts or test suites, receives immediate feedback on failures, and iteratively refines its code until it achieves a 100% passing verification score without human intervention.

4. Phase 3 — Extracting Determinism & Applying Progressive Disclosure

Efficient agent architectures distinguish sharply between tasks requiring probabilistic reasoning and tasks that should be executed deterministically.

The Judgment vs. Determinism Gradient

Divide your development pipeline along a clear operational gradient:

1. Deterministic Work (CLIs & Unix Scripts): Running syntax formatters, executing static analysis, running database migrations, parsing ASTs, and validating file paths.
2. Probabilistic Work (AI Models): Designing feature logic, diagnosing root causes across complex bug reports, synthesizing system requirements, and refactoring architectural patterns.

Progressive Disclosure: Conserving Context Windows

Following the Unix methodology outlined in ICM, apply progressive disclosure to manage model context windows efficiently. Rather than dumping full system prompts and complete documentation into every agent context, supply only the specific context required for the current execution step.

* Directory-Based Context Hierarchy: Use structured files like skill.md, agents.md, and context.md placed in relevant subdirectories.
* On-Demand Skill Loading: Agents read high-level entry points first, loading detailed step-by-step instructions or reference documentation only when navigating into a specific sub-task.
* Token Optimization: Progressive disclosure prevents context degradation, reduces token consumption, and speeds up model response times.

5. Phase 4 — Connecting the Loops: Inner & Outer Loop Orchestration

Scaling from isolated coding sessions to a high-volume pipeline requires connecting your project's Inner Loop to its Outer Loop.

Inner vs. Outer Loop Architecture

* The Outer Loop: External channels where real-world context and user reports originate—Slack discussions, Linear tickets, X/Twitter bug reports, customer support emails, and calendar events.
* The Inner Loop: The core development workspace where agents modify source code, execute test suites, and run verification loops.

The Role of Chief of Staff / Coordinator Agents

In SpaceX AI's GrokBot architecture, outer-loop connectors capture external events and push structured context into cloud-based Coordinator Agents (such as Cursor Projects). A Coordinator Agent functions as an Executive Chef or Chief of Staff:

1. Context Delegation: The Chief of Staff does not write code directly. Instead, it maintains big-picture project context, manages task queues, and delegates execution to specialized worker sub-agents.
2. Issue Buffering & Macro Pattern Recognition: When multiple bug reports arrive simultaneously (e.g., 30 distinct user reports citing application slowdowns), the Chief of Staff queues them in a central buffer document. Instead of spawning 30 fragmented agents that duplicate work or edit conflicting files, the Chief of Staff analyzes the group to identify the overarching architectural root cause.
3. Topology Selection: The Chief of Staff selects the optimal sub-agent topology for the workload—spawning parallel worker agents for independent component fixes, or chaining sequential pipelines for multi-stage refactoring.

6. Phase 5 — Scaling to Autopilot: Post-Merge Sampling & Verifier Fuzzing

The highest level of operational trust is moving from blocking pre-merge code reviews to post-merge sampling—running what is effectively an automated "Dark Factory."

Autopilot Merging & Verifier Fuzzing

To eliminate human review bottlenecks when managing high pull request volumes:

1. Autopilot Execution: Upon completing a feature or bug fix, the worker agent triggers full autopilot mode.
2. Verifier Fuzzing: Autopilot spawns specialized verifier agent ensembles that execute rigorous fuzz testing—actively running the application, clicking through user paths, introducing edge-case inputs, and inspecting diagnostic logs to find regressions.
3. Self-Merging PRs: If all verifier agents and automated verification suites pass with a 100% score, the agent merges its pull request directly into the main repository branch.

Gordon Ramsay Morning Commit Auditing

Operating on autopilot does not mean abandoning quality oversight. Instead, the human Head Chef conducts post-merge sampling:

* Morning History Review: Each morning, review the landed commit history and sample landed pull requests.
* Scrutinize Agent Behaviors: Look past basic code functionality to evaluate structural choices, efficiency, and code elegance.
* Systemic Feedback Loops: When bad patterns are discovered in sampled PRs, do not just revert the code. Use the finding to update your linter rules, narrow TypeScript types, or build new verification skills so agents can never repeat that error.

7. Phase 6 — Continuous Improvement: Mining Transcripts into Reusable Skills

System intelligence should compound over time. Through the pstack architecture developed by Poteto, developers can implement the recall pattern to turn daily agent interactions into permanent organizational skills.

The recall Skill Extraction Workflow

1. Audit Chat Transcripts: Periodically review conversation logs and agent interaction histories to identify moments where human intervention or corrective prompting was required.
2. Extract the Standard Operating Procedure: Isolate the underlying rule, architectural preference, or diagnostic workflow from the transcript.
3. Publish Markdown Skills: Package the extracted procedure into a structured Markdown skill file saved in your project's skills repository (e.g., .cursor/skills/ or pstack directories).
4. Automatic Skill Discovery: Future agents navigating the workspace will automatically read the new skill via progressive disclosure, instantly inheriting past learnings without repeating historical mistakes.

8. Summary: The Michelin Software Kitchen Implementation Matrix

The following implementation matrix summarizes the six core phases, key action items, and primary outcomes required to build an autonomous software factory:

Phase	Strategic Objective	Concrete Action Items	Primary Outcome
Phase 1: Environment	Constrain Codebase	Implement feature directories (Dune architecture), strict type narrowing, and custom lints.	Hard-blocks bad code patterns and prevents monolithic god files.
Phase 2: Verification	Provide "Hands & Eyes"	Build automated verification scripts, enforce TDD, and integrate browser fuzzing harnesses.	Enables autonomous self-correction ("hill climbing") without human proxying.
Phase 3: Determinism	Apply Unix Methodology	Package mechanical tasks into custom CLIs; structure context using progressive disclosure.	Minimizes context window bloat, speeds up execution, and lowers token costs.
Phase 4: Loop Sync	Connect Outer & Inner Loops	Wire outer-loop connectors (Slack/Linear via GrokBot) to Chief of Staff coordinator agents.	Automates context ingestion, macro issue buffering, and sub-agent delegation.
Phase 5: Autopilot	Post-Merge Sampling	Enable verifier fuzzing and self-merging PRs; conduct morning commit sampling audits.	Achieves 24/7 autonomous shipping while maintaining Gordon Ramsay quality control.
Phase 6: Skill Mining	Compound System Quality	Audit transcripts via the pstack recall pattern to extract markdown skill procedures.	Ensures codebase and agent intelligence improve continuously over time.
