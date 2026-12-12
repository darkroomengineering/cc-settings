import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { McpServers } from "../schemas/mcp.ts";
import {
  ANTIGRAVITY_HOOK_ADAPTER,
  ANTIGRAVITY_HOOK_TARGETS,
  antigravityHookDefinition,
} from "./antigravity-hooks.ts";
import { ANTIGRAVITY_PLUGIN } from "./antigravity-state.ts";
import {
  assertRuntimeSourceFile,
  browseeHelperPath,
  EXCLUDED_AGENT_SOURCE_FILES,
  MANAGED_AGENT_SOURCE_FILES,
  stringArray,
} from "./codex-install-state.ts";
import { copyRuntimeManifest } from "./codex-runtime.ts";
import { RUNTIME_SOURCE_FILES } from "./codex-runtime-manifests.ts";
import { FRONTMATTER_RE, parseFrontmatter } from "./frontmatter.ts";
import { readJsonOrNull } from "./json-io.ts";
import { isPlainObject } from "./merge-keyed.ts";

export const ANTIGRAVITY_RULE_BYTES = 24_000;

const HOST_RULES = `---
trigger: always_on
---

# Darkroom on Antigravity

- Invoke shared skills with slash commands. In a plugin install, select the namespaced Darkroom skill. Run \`/skills reload\` in the CLI after changing skills.
- Read the full SKILL.md from disk if Antigravity clips the skill body. Follow native Antigravity workflows where shared instructions name Claude Code or Codex tools.
- Use Antigravity's subagent tool for delegated work. Treat a Claude-specific tool name in a shared agent prompt as a capability and use the available native equivalent.
- Antigravity hooks use JSON decisions. A command error, timeout, or malformed response lets the tool proceed. UserPromptSubmit, PreCompact, and SessionEnd have no exact Antigravity equivalents.
`;

const NATIVE_TOOLS = new Map<string, readonly string[]>([
  ["Read", ["read_file"]],
  ["Glob", ["read_file"]],
  ["Grep", ["read_file"]],
  ["Edit", ["edit_file"]],
  ["MultiEdit", ["edit_file"]],
  ["Write", ["write_file"]],
  ["Bash", ["run_command", "manage_task"]],
  ["Agent", ["invoke_subagent"]],
  ["WebFetch", ["search_web"]],
  ["WebSearch", ["search_web"]],
]);

export function assertAntigravityRuleSize(path: string, contents: string): void {
  const size = Buffer.byteLength(contents);
  if (size > ANTIGRAVITY_RULE_BYTES) {
    throw new Error(`Antigravity rule ${path} is ${size} bytes (limit ${ANTIGRAVITY_RULE_BYTES})`);
  }
}

async function antigravityAgent(sourceDir: string, filename: string): Promise<string> {
  const path = `agents/${filename}`;
  await assertRuntimeSourceFile(sourceDir, path);
  const text = await readFile(join(sourceDir, path), "utf8");
  const metadata = parseFrontmatter(text);
  const name = filename.slice(0, -3);
  if (
    !isPlainObject(metadata) ||
    metadata.name !== name ||
    typeof metadata.description !== "string" ||
    !metadata.description.trim()
  ) {
    throw new Error(`Cannot convert ${path}: matching agent name and description required`);
  }
  const tools = [
    ...new Set(stringArray(metadata.tools).flatMap((tool) => NATIVE_TOOLS.get(tool) ?? [])),
  ];
  return [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(metadata.description.trim())}`,
    "mainAgent: false",
    "subagent: true",
    ...(tools.length > 0 ? [`tools: ${JSON.stringify(tools)}`] : []),
    "---",
    text.replace(FRONTMATTER_RE, "").trimStart(),
  ].join("\n");
}

async function antigravityMcp(sourceDir: string, homeDir: string): Promise<unknown> {
  const sourceFile = "config/20-mcp.json";
  await assertRuntimeSourceFile(sourceDir, sourceFile);
  const document = await readJsonOrNull(join(sourceDir, sourceFile));
  if (!isPlainObject(document) || !isPlainObject(document.mcpServers)) {
    throw new Error(`Missing MCP servers in ${sourceFile}`);
  }
  const originalServers = document.mcpServers;
  const servers = McpServers.parse(originalServers);
  const entries = Object.entries(servers).map(([name, server]) => {
    if (server.type === "sse") throw new Error(`Antigravity requires Streamable HTTP for ${name}`);
    if (server.type === "http") {
      return [name, { serverUrl: server.url, headers: server.headers }] as const;
    }
    const original = originalServers[name];
    const cwd = isPlainObject(original) ? original.cwd : undefined;
    if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd))) {
      throw new Error(`Antigravity requires an absolute MCP cwd for ${name}`);
    }
    return [name, { command: server.command, args: server.args, env: server.env, cwd }] as const;
  });
  const browsee = browseeHelperPath(homeDir);
  const mcpServers = Object.fromEntries(entries);
  if (browsee && !Object.hasOwn(mcpServers, "browsee")) mcpServers.browsee = { command: browsee };
  return { mcpServers };
}

function json(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

export async function buildAntigravityPackage(
  sourceDir: string,
  destination: string,
  version: string,
  hookRoot: string,
  homeDir: string = homedir(),
): Promise<void> {
  const source = await lstat(sourceDir);
  if (!source.isDirectory() || source.isSymbolicLink()) {
    throw new Error(`Antigravity install source is not a safe directory: ${sourceDir}`);
  }
  await assertRuntimeSourceFile(sourceDir, "AGENTS.md");
  const rules = await readFile(join(sourceDir, "AGENTS.md"), "utf8");
  assertAntigravityRuleSize("rules/AGENTS.md", rules);
  assertAntigravityRuleSize("rules/darkroom-antigravity.md", HOST_RULES);
  const agents = [...MANAGED_AGENT_SOURCE_FILES, ...EXCLUDED_AGENT_SOURCE_FILES].sort();
  const [agentPrompts, mcp] = await Promise.all([
    Promise.all(
      agents.map(
        async (file) => [`agents/${file}`, await antigravityAgent(sourceDir, file)] as const,
      ),
    ),
    antigravityMcp(sourceDir, homeDir),
  ]);
  const artifacts = [
    ...new Set([
      ...RUNTIME_SOURCE_FILES.filter((path) => /^(src\/|skills\/)/.test(path)),
      ANTIGRAVITY_HOOK_ADAPTER,
      ...Object.values(ANTIGRAVITY_HOOK_TARGETS),
      "src/lib/installed-hook-runner.ts",
    ]),
  ];
  await Promise.all(artifacts.map((path) => assertRuntimeSourceFile(sourceDir, path)));
  await copyRuntimeManifest(sourceDir, destination, artifacts);
  // Antigravity packages have no dependency tree. Resolve Zod from the installer
  // so a cold preview never needs Bun's package auto-install or a registry.
  const audit = join(destination, "src/scripts/audit-route.ts");
  const bundle = await Bun.build({
    entrypoints: [audit],
    target: "bun",
    minify: { whitespace: true },
    plugins: [
      {
        name: "installer-dependencies",
        setup(build) {
          build.onResolve({ filter: /^zod$/ }, () => ({
            path: Bun.resolveSync("zod", import.meta.dir),
          }));
        },
      },
    ],
  });
  const [output] = bundle.outputs;
  if (!output || bundle.outputs.length !== 1) throw new Error("Expected one audit bundle");
  await writeFile(audit, await output.text());
  const files = {
    "plugin.json": json({
      $schema: "https://antigravity.google/schemas/v1/plugin.json",
      name: ANTIGRAVITY_PLUGIN,
      displayName: "Engine",
      version,
      description: "Darkroom Engineering coding standards and reusable engineering workflows.",
      author: "Darkroom Engineering",
      repository: "https://github.com/darkroomengineering/engine",
    }),
    "rules/AGENTS.md": rules,
    "rules/darkroom-antigravity.md": HOST_RULES,
    "hooks.json": json({ darkroom: antigravityHookDefinition(hookRoot) }),
    "mcp_config.json": json(mcp),
    ...Object.fromEntries(agentPrompts),
  };
  await Promise.all(
    ["agents", "rules"].map((dir) => mkdir(join(destination, dir), { recursive: true })),
  );
  await Promise.all(
    Object.entries(files).map(([path, contents]) =>
      writeFile(join(destination, path), contents, { flag: "wx" }),
    ),
  );
}
