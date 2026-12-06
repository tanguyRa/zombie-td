// Playwright's Firefox with its driver (Juggler) patched to run WASM at full
// speed. Juggler makes every page and worker a `Debugger` debuggee, and
// SpiderMonkey then compiles WASM in debug mode (baseline only, no Ion):
// our sim ran ~6-10x slower than in Chromium. `allowUnobservedWasm` lets a
// debuggee keep optimized WASM. The patch goes into a copy under
// web/node_modules/.cache, made once per Firefox build; Playwright's own
// browser cache is never touched.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { firefox } from "@playwright/test";

const CACHE = fileURLToPath(new URL("../node_modules/.cache/", import.meta.url));
const JUGGLER = "chrome/juggler/content/content/";
/** Each Juggler file: the line in it that makes a debugger, and that debugger. */
const PATCHES: Record<string, [string, string]> = {
  "WorkerMain.js": ["const dbg = new Debugger(global);", "dbg"],
  "Runtime.js": ["this._debugger = new Debugger();", "this._debugger"],
};

/** The patched Firefox's executable, or undefined if Playwright's Firefox
 *  is not installed (Playwright then reports that itself). */
export function patchedFirefox(): string | undefined {
  const exe = firefox.executablePath();
  if (!existsSync(exe)) return undefined;
  // The browser's own directory: ms-playwright/firefox-<build>.
  const root = exe.match(/^(.*[\\/]firefox-\d+)[\\/]/)?.[1];
  if (!root) throw new Error(`no firefox-<build> directory above ${exe}`);
  const out = join(CACHE, `${basename(root)}-wasm`);
  const patched = join(out, relative(root, exe));
  if (existsSync(patched)) return patched;

  const tmp = `${out}.tmp-${process.pid}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(CACHE, { recursive: true });
  execFileSync("cp", ["-R", root, tmp]);
  const omni = execFileSync("find", [tmp, "-name", "omni.ja"], { encoding: "utf8" })
    .split("\n")
    .filter(Boolean)
    .find((f) => {
      try {
        execFileSync("unzip", ["-l", f, `${JUGGLER}Runtime.js`], { stdio: "ignore" });
        return true;
      } catch {
        return false;
      }
    });
  if (!omni) throw new Error(`no omni.ja with ${JUGGLER} in ${root}`);
  const work = join(tmp, ".juggler-patch");
  for (const [file, [line, dbg]] of Object.entries(PATCHES)) {
    const entry = JUGGLER + file;
    const src = execFileSync("unzip", ["-p", omni, entry], { encoding: "utf8" });
    if (src.split(line).length !== 2) throw new Error(`Juggler changed: "${line}" is not in ${entry} once; update e2e/firefox.ts`);
    mkdirSync(dirname(join(work, entry)), { recursive: true });
    writeFileSync(join(work, entry), src.replace(line, `${line} ${dbg}.allowUnobservedWasm = true;`));
  }
  execFileSync("zip", ["-q", omni, ...Object.keys(PATCHES).map((f) => JUGGLER + f)], { cwd: work });
  rmSync(work, { recursive: true });
  renameSync(tmp, out);
  return patched;
}
