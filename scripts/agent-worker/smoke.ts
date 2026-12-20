/**
 * Bundle smoke test: loads a built module bundle the way the real shell does and renders it once
 * in headless Chrome (or Edge), to catch the "builds fine, crashes on load" class of bugs.
 *
 * The page gets the same globals boot-shell.tsx and shell-core provide (__React,
 * __ReactJsxRuntime, __ReactDOM, __ReactDOMClient, __ModuleCore), and the module is rendered
 * inside module-core's providers with stub AWS clients that always reject. So it can't sign in
 * or see real data: failed AWS/network calls and unhandled promise rejections are only warnings.
 *
 * Failures: the bundle throws while loading, doesn't set window.RemoteModule, has no usable
 * export, or throws while rendering (caught by an error boundary or as an uncaught exception).
 */

import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";
import { readText } from "./util.ts";
import type { Workspace } from "./workspaces.ts";

export type SmokeResult = {
  workspace: string;
  ok: boolean;
  errors: string[];
  warnings: string[];
};

const RENDER_SETTLE_MS = 2000;
const STUB_ERROR = "smoke test: no AWS access";

function harnessSource(coreEntry: string): string {
  return `
import * as React from "react";
import * as ReactDOM from "react-dom";
import * as ReactDOMClient from "react-dom/client";
import * as ReactJsxRuntime from "react/jsx-runtime";
import * as moduleCore from ${JSON.stringify(coreEntry)};

const w = window as any;
w.__React = React;
w.__ReactJsxRuntime = ReactJsxRuntime;
w.__ReactDOM = ReactDOM;
w.__ReactDOMClient = ReactDOMClient;
w.__ModuleCore = moduleCore;
w.__smokeErrors = [] as string[];
w.__smokeWarnings = [] as string[];

window.addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  const reason = event.reason instanceof Error ? event.reason.message : String(event.reason);
  w.__smokeWarnings.push("unhandled rejection: " + reason);
});

const noAws = async (): Promise<never> => { throw new Error(${JSON.stringify(STUB_ERROR)}); };
const stubClient = { send: noAws };

class Boundary extends React.Component<{ children: React.ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };
  static getDerivedStateFromError(error: Error) { return { error }; }
  componentDidCatch(error: Error) { w.__smokeErrors.push("render error: " + (error.stack || error.message)); }
  render() { return this.state.error ? null : this.props.children; }
}

w.__smokeRender = async (exportName: string) => {
  const exports = w.RemoteModule;
  if (!exports) return "bundle did not assign window.RemoteModule";
  const Component = exports[exportName];
  if (typeof Component !== "function" && !(Component && typeof Component === "object")) {
    return "window.RemoteModule." + exportName + " is not a React component";
  }
  const auth = {
    awsCredentialProvider: noAws,
    signOut: () => {},
    getS3Client: async () => stubClient,
    getDdbClient: async () => stubClient,
    tables: {},
  };
  const config = { id: "smoke", app: { bucket: "smoke", key: "smoke" }, meta: {} };
  const el = document.createElement("div");
  el.style.width = "1200px";
  el.style.height = "800px";
  document.body.appendChild(el);
  const { AuthProvider, EditModeProvider, ResourceRegistryProvider, AgentSkillRegistryProvider } = moduleCore as any;
  ReactDOMClient.createRoot(el).render(
    <ResourceRegistryProvider>
      <AgentSkillRegistryProvider>
        <EditModeProvider>
          <AuthProvider {...auth}>
            <Boundary>
              <React.Suspense fallback={null}>
                <Component config={config} />
              </React.Suspense>
            </Boundary>
          </AuthProvider>
        </EditModeProvider>
      </AgentSkillRegistryProvider>
    </ResourceRegistryProvider>
  );
  await new Promise((resolve) => setTimeout(resolve, ${RENDER_SETTLE_MS}));
  return null;
};
`;
}

/** Bundles the harness against the repo's own React and core sources. */
async function buildHarness(repoRoot: string): Promise<string> {
  const esbuild = await import("esbuild");
  const dir = join(repoRoot, "node_modules", ".agent-smoke");
  mkdirSync(dir, { recursive: true });
  const entry = join(dir, "harness.tsx");
  writeFileSync(entry, harnessSource(join(repoRoot, "core", "src", "index.ts").replace(/\\/g, "/")));
  const result = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    jsx: "automatic",
    target: "es2022",
    absWorkingDir: repoRoot,
    define: { "process.env.NODE_ENV": '"development"' },
    logLevel: "silent",
  });
  return result.outputFiles[0]!.text;
}

async function launchBrowser() {
  const { chromium } = await import("playwright-core");
  const explicit = process.env["AGENT_SMOKE_BROWSER"];
  if (explicit) return chromium.launch({ executablePath: explicit, headless: true });
  const failures: string[] = [];
  for (const channel of ["chrome", "msedge"]) {
    try {
      return await chromium.launch({ channel, headless: true });
    } catch (err) {
      failures.push(`${channel}: ${(err as Error).message.split("\n")[0]}`);
    }
  }
  throw new Error(
    "No browser for the smoke test. Install Google Chrome or Edge, or set AGENT_SMOKE_BROWSER to a Chromium executable.\n" +
      failures.join("\n"),
  );
}

export async function smokeTestBundles(repoRoot: string, workspaces: Workspace[]): Promise<SmokeResult[]> {
  if (!workspaces.length) return [];
  const harness = await buildHarness(repoRoot);
  const browser = await launchBrowser();
  const results: SmokeResult[] = [];
  try {
    for (const ws of workspaces) {
      const errors: string[] = [];
      const warnings: string[] = [];
      const bundlePath = join(repoRoot, ws.dir, "dist", "bundle.js");
      let bundle: string;
      try {
        bundle = readText(bundlePath);
      } catch {
        results.push({ workspace: ws.dir, ok: false, errors: [`no built bundle at ${ws.dir}/dist/bundle.js`], warnings });
        continue;
      }

      const page = await browser.newPage();
      page.on("pageerror", (err) => {
        if (err.message.includes(STUB_ERROR)) warnings.push(`uncaught (stub AWS): ${err.message}`);
        else errors.push(`uncaught: ${err.stack || err.message}`);
      });
      page.on("console", (msg) => {
        if (msg.type() === "error") warnings.push(`console.error: ${msg.text().slice(0, 500)}`);
      });
      try {
        await page.goto("about:blank");
        await page.addScriptTag({ content: harness });
        try {
          await page.addScriptTag({ content: bundle });
        } catch (err) {
          errors.push(`bundle failed to load: ${(err as Error).message}`);
        }
        if (!errors.length) {
          const problem = await page.evaluate((name) => (window as any).__smokeRender(name), "default");
          if (problem) errors.push(problem as string);
          const inPage = await page.evaluate(() => ({
            errors: (window as any).__smokeErrors as string[],
            warnings: (window as any).__smokeWarnings as string[],
          }));
          errors.push(...inPage.errors);
          warnings.push(...inPage.warnings);
        }
      } finally {
        await page.close();
      }
      results.push({ workspace: ws.dir, ok: errors.length === 0, errors, warnings });
    }
  } finally {
    await browser.close();
  }
  return results;
}
