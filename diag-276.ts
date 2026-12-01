import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

const t = tmpdir();
console.log("tmpdir", t);
console.log("realpath", realpathSync(t));
try {
  console.log("realpath.native", realpathSync.native(t));
} catch (e) {
  console.log("native err", e);
}
const tmp = realpathSync(t);
const fixture = mkdtempSync(join(tmp, "cc-diag-"));
const linked = join(fixture, "linked");
const gitDir = join(linked, "metadata", "git");
mkdirSync(join(linked, "metadata"), { recursive: true });
const r = spawnSync("git", ["init", "-q", "--separate-git-dir", gitDir, linked], {
  encoding: "utf8",
});
console.log("git status", r.status, r.stderr);
const dotGit = readFileSync(join(linked, ".git"), "utf8");
console.log(".git file", JSON.stringify(dotGit));
const m = dotGit.match(/^gitdir:\s*(.+?)\s*$/m)?.[1] ?? "";
const resolved = resolve(linked, m);
console.log("parsed", JSON.stringify(m), "resolved", resolved);
const component = join(linked, "metadata");
console.log("component", component, "sep", JSON.stringify(sep));
console.log(
  "startsWith",
  resolved.toLowerCase().startsWith(`${component.toLowerCase()}${sep}`),
);
const hook = spawnSync("bun", ["src/hooks/safety-net.ts"], {
  input: JSON.stringify({
    tool_name: "Bash",
    tool_input: { command: "cd . && rm -rf metadata" },
    cwd: linked,
  }),
  encoding: "utf8",
  env: { ...process.env, CDPATH: undefined },
});
console.log("hook", hook.status, hook.stdout, hook.stderr);
