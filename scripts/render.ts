// Draws the plugin's UI to PNG files with the desktop app's own renderer: no window, demo data, its own data folder.
// The flags are in the app's `--help`, not in the plugin docs, so an app update may change them.
//
//   bun run render [pill|panel|panel-full|settings ...]
//
// Not covered: clicking the pill and scrolling the panel, since replayed input doesn't reach them.

import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const OUT = join(ROOT, ".render");
const APP = process.env.OPENCODE_APP ?? "/Applications/OpenCode 2.app/Contents/MacOS/OpenCode";

// Clicks are in points at the view's size.
const VIEWS: Record<string, { scene: string; size: string; at: number; openPanel?: true; clicks?: [at: number, x: number, y: number][] }> = {
  pill: { scene: "session", size: "1200x800", at: 4 },
  // As it opens in a normal window, and tall enough for all of it.
  panel: { scene: "session", size: "1200x800", at: 8, openPanel: true },
  "panel-full": { scene: "session", size: "1200x2100", at: 8, openPanel: true },
  settings: { scene: "plugin-inspector", size: "1200x1000", at: 4, clicks: [[1.5, 909, 176]] },
};

const names = process.argv.slice(2).length ? process.argv.slice(2) : Object.keys(VIEWS);
const unknown = names.filter((name) => !VIEWS[name]);
if (unknown.length) throw new Error(`Unknown view: ${unknown.join(", ")}. One of: ${Object.keys(VIEWS).join(", ")}`);

const work = join(tmpdir(), "opencode-cache-management-render");
await rm(work, { recursive: true, force: true });
await mkdir(join(work, "gui"), { recursive: true });
await mkdir(join(work, "home"), { recursive: true });
await mkdir(OUT, { recursive: true });

await cp(join(ROOT, "gui", "plugin.toml"), join(work, "gui", "plugin.toml"));
const bundle = await readFile(join(ROOT, "gui", "init.js"), "utf8");
const services = bundle.split("\n").find((line) => line.includes("= ctx.services;"));
if (!services) throw new Error("The bundle no longer takes its services from ctx.services: update scripts/render.ts");
const demo = await readFile(join(import.meta.dir, "demo-server.js"), "utf8");

let failed = false;
for (const name of names) {
  const view = VIEWS[name]!;
  const added = `${services}\nconst __openPanel = ${view.openPanel === true};\n${demo}`;
  await writeFile(join(work, "gui", "init.js"), bundle.replace(services, () => added).replaceAll("Server.", "__server."));
  const script = join(work, `${name}.json`);
  await writeFile(script, JSON.stringify((view.clicks ?? []).map(([at, x, y]) => ({ at, type: "click", x, y }))));
  const png = join(OUT, `${name}.png`);
  await rm(png, { force: true });
  const app = Bun.spawn(
    [APP, "--plugin-dir", join(work, "gui"), "--scene", view.scene, "--size", view.size, "--settle", "--script", script, "--at", String(view.at), "--snap", png],
    { env: { ...process.env, HOME: join(work, "home"), HEX_APPLICATION_SUPPORT_DIR: join(work, "home") }, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  const output = (await new Response(app.stdout).text()) + (await new Response(app.stderr).text());
  const errors = [...new Set(output.split("\n").filter((line) => line.startsWith("plugin cache-management:")))];
  const ok = (await app.exited) === 0 && (await Bun.file(png).exists()) && !errors.some((line) => line.includes("Error"));
  failed ||= !ok;
  console.log(`${ok ? "ok    " : "FAILED"} ${png}`);
  for (const line of errors.slice(0, 5)) console.log(`       ${line}`);
  if (!ok && !errors.length) console.log(output.slice(-600));
}
process.exit(failed ? 1 : 0);
