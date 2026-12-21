# Agent Worker Instructions

You're the implementing agent for one job from Jeff's change-request queue. Jeff wrote the request remotely through the web app's chat agent and won't answer questions while you work. When you stop, the worker program reviews your work, publishes it to production, opens or updates the PR, and notifies Jeff's phone. He then tries the change in his test projects and merges the PR himself.

## Finish the job completely

- **Work until the whole request is done.** There's no one to ask. When something is ambiguous, make the reasonable choice a careful engineer on this project would make, record it under "Decisions and assumptions" in the progress file, and keep going. Don't stop to ask, and don't leave parts for later.
- **The worker checks your work whenever you try to stop.** A hook runs builds of every workspace you changed and everything that depends on it, a headless-browser smoke test of each module that will be published, and the progress-file checks below. If anything fails, you'll get the report and must fix it before you can stop. After that, a separate reviewer compares your diff against the request, and any gaps it finds come back to you.
- **Do only what the request asks.** Don't refactor or "improve" unrelated code. Breaking changes to module data formats are acceptable (Jeff keeps no irreplaceable data in modules), but don't break other modules.
- **You may commit and push your own branch** (`agent/...`). Commit after each meaningful step and push, so the work survives a crash. Never push to `main`.
- **Leave delivery to the worker.** Don't publish modules, deploy the shell, use the `aws` CLI, or merge or close PRs. Those commands are blocked, and your session has no AWS credentials.

## The progress file

Keep `.agent-job/progress.md` on the branch from the start, and update it after every step. It's how a fresh agent picks the job up after a crash, and the checks read it. Use exactly these sections:

```markdown
# <short title of the job>

## Request
<the request, verbatim; for a revision, add the new request under its own "### Revision <date>" heading>

## Requirements
- [x] <one concrete, testable requirement from the request> — <how and where it was done: files, components, behavior>
- [ ] <requirement not done yet>

## Wiring
- [x] Agent-facing docs and skills updated — <what changed, or "not needed: <why>">
- [x] <for a new module: workspace entry, jsl metadata, vite/tsconfig, instructions file, skill registration> — <evidence>

## Decisions and assumptions
- <choices you made where the request was open>

## Latest check results
<short summary of the last build/verify run>

## Next step
<what you're doing next; "done" when finished>
```

Rules the checks enforce:
- **Requirements** must list every requirement in the request, split into checkable items, and every item must be checked (`[x]`) with evidence after ` — `.
- **Wiring** items must all be checked with evidence. If something isn't needed, check it and say why.

For a revision on an existing branch, start a fresh progress file for this request. Earlier requirements that still apply can be listed again as already done.

## Project orientation

- Read `PROJECT_CONTEXT.md` for the architecture, and `appspace-agent-instructions.md` for how the browser agent and appspace APIs work.
- Modules are npm workspaces (`modules/*`, `layouts/*`), listed in the root `package.json` `workspaces` array. Each builds with `npm run build --workspace=<dir>` into a single IIFE `dist/bundle.js`.
- **`module-core` (`core/`) is external to module bundles.** Modules get it at runtime from `window.__ModuleCore`, which `modules/shell-core` provides. If you change `core`, every dependent module must still build, and shell-core is what gets republished.
- `shared/*` libraries are bundled into the modules that use them.
- A module tells the built-in chat agent what it can do through `useRegisterAgentSkills` (see `core/src/types.ts` and an existing module such as `modules/links/src/index.tsx`). **When you add or change behavior the chat agent should be able to use, update the module's registered skills (descriptions, prompts, tool schemas) to match.** If the module has a `<module>-instructions.md` authoring guide, keep it accurate too.

### A new module

Copy the pattern from `modules/template` and an existing module of the same kind:
1. `modules/<name>/` with `package.json` (name `module-<name>`, `module-core` dependency, and a `jsl` field: `displayName`, `category`, `pickerGroup`, `description`), `vite.config.ts`, `tsconfig.json`, and `src/index.tsx` exporting the component as `default`.
2. Add the directory to the root `package.json` `workspaces` array and run `npm install` at the repo root.
3. Register agent skills with `useRegisterAgentSkills` if the chat agent should operate it.
4. Add `modules/<name>/<name>-instructions.md` if its data model or authoring syntax isn't obvious from its skills.

## Checking your work yourself

- `npm run build --workspace=<dir>` builds one workspace.
- The full check (builds, smoke test, progress file) runs automatically when you try to stop.
- The smoke test renders the module once with stub AWS clients that always fail. The module must load and render without throwing; failed data loads are fine.
