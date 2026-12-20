/**
 * Maps changed files to the npm workspaces they affect: which need building, which need
 * publishing, and whether the shell must be redeployed.
 *
 * Runtime facts this encodes (see vite.config.ts in any module):
 *   - `module-core` (core/) is EXTERNAL to every module bundle. Modules get it at runtime from
 *     window.__ModuleCore, which module-shell-core provides. A core change therefore rebuilds
 *     every dependent (to catch type errors) but only needs module-shell-core republished.
 *   - shared/* libraries are BUNDLED into the modules that use them, so a change there rebuilds
 *     and republishes those modules.
 *   - apps/shell is deployed with deploy-shell.ts, not published to the registry.
 */

import { existsSync } from "fs";
import { join } from "path";
import { readText } from "./util.ts";

export type Workspace = {
  dir: string;          // relative to the repo root, forward slashes, e.g. "modules/test-manager"
  name: string;         // package name, e.g. "module-test-manager"
  publishable: boolean; // has a `jsl` field, so publish-module.ts can publish it
  hasBuild: boolean;
  localDeps: string[];  // names of other workspaces it depends on
};

const CORE = "module-core";
const SHELL_CORE = "module-shell-core";
const SHELL_APP_DIR = "apps/shell";

export function readWorkspaces(repoRoot: string): Workspace[] {
  const root = JSON.parse(readText(join(repoRoot, "package.json"))) as { workspaces?: string[] };
  const dirs = root.workspaces ?? [];
  const raw = dirs
    .filter((dir) => existsSync(join(repoRoot, dir, "package.json")))
    .map((dir) => {
      const pkg = JSON.parse(readText(join(repoRoot, dir, "package.json"))) as {
        name: string;
        jsl?: unknown;
        scripts?: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      return { dir: dir.replace(/\\/g, "/"), pkg };
    });
  const names = new Set(raw.map((r) => r.pkg.name));
  return raw.map(({ dir, pkg }) => ({
    dir,
    name: pkg.name,
    publishable: pkg.jsl !== undefined,
    hasBuild: Boolean(pkg.scripts?.["build"]),
    localDeps: Object.keys({ ...pkg.dependencies, ...pkg.devDependencies }).filter((d) => names.has(d)),
  }));
}

export function workspaceForFile(workspaces: Workspace[], file: string): Workspace | undefined {
  const normalized = file.replace(/\\/g, "/");
  return workspaces.find((ws) => normalized === ws.dir || normalized.startsWith(ws.dir + "/"));
}

/** All workspaces that (transitively) depend on any of `names`, optionally ignoring some edges. */
function dependentsOf(workspaces: Workspace[], names: Set<string>, ignoreDep?: string): Set<string> {
  const result = new Set<string>();
  let frontier = [...names];
  while (frontier.length) {
    const next: string[] = [];
    for (const ws of workspaces) {
      if (result.has(ws.name) || names.has(ws.name)) continue;
      const deps = ignoreDep ? ws.localDeps.filter((d) => d !== ignoreDep) : ws.localDeps;
      if (deps.some((d) => frontier.includes(d))) {
        result.add(ws.name);
        next.push(ws.name);
      }
    }
    frontier = next;
  }
  return result;
}

export type ChangePlan = {
  changed: Workspace[];   // workspaces containing changed files
  build: Workspace[];     // changed + every dependent, in workspace order
  publish: Workspace[];   // registry modules to publish
  deployShell: boolean;   // apps/shell (the sign-in shell) must be redeployed
};

export function planForChangedFiles(workspaces: Workspace[], files: string[]): ChangePlan {
  const changedNames = new Set<string>();
  for (const file of files) {
    const ws = workspaceForFile(workspaces, file);
    if (ws) changedNames.add(ws.name);
  }

  const buildNames = new Set([...changedNames, ...dependentsOf(workspaces, changedNames)]);

  // Publishing ignores the module-core edge (it's external at runtime) and adds shell-core instead.
  const publishNames = new Set([...changedNames, ...dependentsOf(workspaces, changedNames, CORE)]);
  if (changedNames.has(CORE)) publishNames.add(SHELL_CORE);

  const byName = (set: Set<string>) => workspaces.filter((ws) => set.has(ws.name));
  return {
    changed: byName(changedNames),
    build: byName(buildNames).filter((ws) => ws.hasBuild),
    publish: byName(publishNames).filter((ws) => ws.publishable),
    deployShell: [...changedNames].some((name) => workspaces.find((ws) => ws.name === name)?.dir === SHELL_APP_DIR),
  };
}
