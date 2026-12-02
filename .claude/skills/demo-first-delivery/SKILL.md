---
name: demo-first-delivery
description: Keeps implementation focused on the smallest demo-ready change. Use for feature work, refactors, and bug fixes when scope, testing, generated code, or production hardening could expand unnecessarily.
---

# Demo-First Delivery

## Purpose

Ship the smallest correct change that satisfies the user's current milestone. Keep production hardening, broad refactors, and low-value test expansion as explicit follow-up work instead of silently adding them to the current task.

## Before editing

1. If proposing a new project task, include a short estimate: difficulty, active time, likely elapsed time, confidence, assumptions, and risks. Do not repeat that estimate merely because you are starting work on an already accepted task.
2. Read the task's **Done looks like** and **Out of scope** sections.
3. Classify each requested item:
   - **Demo-critical** — must work for the requested user flow.
   - **Safety-critical** — small validation needed to prevent data loss, security issues, duplicate sends, or misleading output.
   - **Hardening/future** — resilience, migrations, exhaustive edge cases, broad cleanup, or scale work not needed for the milestone.
4. Write a minimal implementation plan with no more than three workstreams. Do not add hardening work without telling the user.

### Project task versus direct Build mode

Do not create a project task just because a request has multiple implementation steps.
For a clear, small change with one owner, focused validation, and no need for
cross-session tracking or an isolated executor, work directly in Build mode. Create a
project task when the user asks for persistent tracking, the work is a durable
milestone, or it genuinely needs independent execution, dependencies, or a separate
release gate.

This is a planning recommendation only. The user decides whether to use direct work,
Claude Code, another coding agent, or the project-task system.

### Task boundary check

Before proposing, accepting, or implementing a task:

1. Identify what upstream tasks already provide and treat their merged behavior as an input, not work to repeat.
2. Name the exact behavior this task owns.
3. Name the next downstream task and keep its behavior out of the current implementation.
4. Add a short boundary note to the plan: **Already provided**, **Owned here**, and **Deferred/downstream**.
5. If an upstream task merged with overlap, compare the merged result with the plan and trim the remaining scope before editing. Do not “finish the whole feature” by absorbing adjacent phases.

Boundary decisions apply to code and validation: do not add tests for an upstream or downstream responsibility merely because the same feature folder is involved. Keep only the smallest compatibility check needed at the boundary.

### Economical planning and Lite execution

Use a two-pass workflow when the workspace supports model modes:

1. **Economical mode — plan/review:** inspect the task, upstream merged behavior, relevant files, and risks; produce the inventory, ownership boundary, minimal workstreams, and quality gate before implementation.
2. **Lite mode — execute:** implement only that approved brief. Do not ask Lite mode to rediscover product scope, redesign the architecture, expand test matrices, or absorb adjacent tasks.
3. **Validation pass:** run the named focused checks and inspect the user-visible output. If quality is below the acceptance criteria, make the smallest corrective change or return to Economical mode for replanning.

Every plan intended for Lite execution should include:

- **Input contract** — what upstream behavior/data already exists.
- **Change list** — the smallest concrete edits expected.
- **Do not change** — adjacent files, responsibilities, and test suites to avoid.
- **Quality gate** — observable output and the exact focused checks that must pass.

Lite mode is an executor, not the scope owner. If the implementation reveals a new responsibility, stop and report it instead of silently expanding the task.

## Scope rule

Prefer the smallest change that preserves the existing architecture.

- Change only the feature-owned files needed for the acceptance criteria.
- Do not rewrite adjacent features merely because their code could be cleaner.
- Do not migrate unrelated consumers to a new abstraction unless the current feature would otherwise be incorrect.
- Do not add new generated API contracts unless the externally consumed response shape actually changes.
- When generated code is required, regenerate only the affected package and verify the diff contains only expected generated output.
- Do not add a new service, cache layer, error taxonomy, or persistence model for a demo unless the task explicitly requires it.

## Testing budget

Testing is required, but it must be proportional.

### Default demo validation

Run only:

1. The smallest relevant test or check — prefer one test file or one named test over the full feature suite.
2. One relevant typecheck/build check.
3. One smoke test of the user-visible path.

For a backend data change, the smoke test should be one real request through the production path. For a UI change, use one focused interaction or screenshot.

### Add more tests only when

- The test protects a stated acceptance criterion.
- The behavior is destructive, security-sensitive, financial, or idempotency-sensitive.
- A bug was actually observed and the test prevents its recurrence.
- The change crosses a service boundary and a small contract test is the cheapest way to prove the boundary.

### Refactor exception

Do not apply the small feature test budget blindly to a pure reorganisation or migration. If the task explicitly promises behavior parity across multiple existing pages, routes, or public APIs, broad verification is part of the acceptance criteria. For those tasks:

- Test the surfaces named in **Done looks like**.
- Keep the implementation behavior-neutral.
- Do not add new feature behavior, hardening, or unrelated cleanup while validating the refactor.
- Stop once the stated parity checks pass.

A feature-module reorganisation that promises behavior parity is the reference example: broad page, typecheck, build, and focused-test validation is justified because preserving the existing application is the whole task. The lesson is not “test less”; it is “test according to the task's actual acceptance criteria.”

Do not automatically add:

- CSV mutation tests
- image pixel/render-cache parity tests
- exhaustive malformed-payload matrices
- browser screenshots that do not exercise the changed flow
- unrelated frontend or workspace typechecks
- production-like load, retry, or failure simulations

If a useful hardening test is out of scope, suggest it as a separate follow-up task instead of implementing it now. Use the `test_gaps` category and describe the user-visible risk it would protect.

## Generated code and stale artifacts

Generated code is not automatically a reason to expand scope.

1. If an API response shape changes, update the source contract and run the required codegen once.
2. Inspect the generated diff; reject unrelated churn.
3. If a typecheck fails because a dependency's declarations are stale, rebuild only that dependency or report it as a pre-existing environment issue.
4. Never change application logic to work around stale generated declarations.

## Stop conditions

Stop implementation when all of these are true:

- The demo-critical acceptance criteria pass.
- Safety-critical behavior has one focused check.
- The targeted test/check passes.
- The changed user path has been smoke-tested.
- Remaining ideas are documented as follow-up tasks or explicitly deferred.

Do not continue with “while we are here” cleanup after the stop conditions pass.

## Example: single-source-of-truth refactor

The requested outcome was to stop a report feature from calculating business figures independently and make it consume the canonical data service.

### Minimal implementation

1. Add one typed Data Service adapter for network and store Pulse data.
2. Replace the Pulse report builder's local formulas with adapter calls.
3. Update the async call sites and make service failures visible.
4. Add one adapter contract test and one real report smoke test.
5. Run `pnpm run check:pulse`, verify one founder/manager render, commit, and stop.

### Correctly deferred

- Moving Ask Munim's store context to the Data Service.
- Broad partial-day/date-gap taxonomy.
- CSV mutation plus dashboard/Pulse/image parity.
- Full frontend schema/typecheck cleanup.
- Render-cache redesign.
- Expanded documentation and architecture hardening.

These can be separate tasks if they matter to the demo or production plan. They should not be bundled into the source-of-truth refactor by default.

## Communication format

When scope expands or a check fails outside the feature:

1. Say whether it blocks the requested demo.
2. Explain the smallest workaround or whether to defer it.
3. Do not silently fix unrelated issues.
4. End with:
   - **Done now**
   - **Deferred**
   - **Checks run**

## Task priority and estimates

The project task system does not expose a native priority field, so every visible task title uses a filterable prefix. Put the prefix at the start of both the task title and the first line of its plan file:

- `P0:` — user-designated current priority, immediate blocker, or existing active/completed history.
- `P1:` — important planned work that should be surfaced soon.
- `P2:` — intentionally selected medium-priority work.
- `P3:` — default for newly proposed work.

When proposing a new task:

1. Default to `P3`.
2. Use `P1` only when the work is important enough to surface soon, and explain why in the proposal.
3. Never assign `P0` unless the user explicitly moves it up in the chat.
4. Include the difficulty/effort estimate at proposal time: difficulty, active time, likely elapsed time, confidence, assumptions, and risks.

When an existing task becomes active or is completed/merged, use `P0` for its title unless the user has specified another priority. Cancelled tasks do not need priority maintenance.

Priority and task state are separate. A task moving between Drafts, Active, Ready, Merging, or Merged does not automatically change its priority; when the project priority changes, update the title and plan-file heading explicitly. When syncing a plan file, preserve the prefix so it is not lost.
