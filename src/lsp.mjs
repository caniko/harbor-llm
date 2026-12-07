#!/usr/bin/env node
// Harbor LSP bridge. A project's Harbor LSP map layers its OpenCode config files
// and the OPENCODE_CONFIG_CONTENT its devshell exports. Harnesses that cannot
// read these from the project's environment use this CLI:
//
//   harbor-llm-lsp list [DIR]                  print {name: {command, extensions, env?, initialization?, fingerprint}}
//   harbor-llm-lsp omp [DIR]                   print OMP's project LSP overrides
//   harbor-llm-lsp serve [--trusted-only] SELECTOR[,...] [DIR]
//
// `serve` gives agent harnesses an agent profile: AGENT_DEFAULTS under the
// project map's `initialization` under the client's own initializationOptions,
// merged into `initialize`. HARBOR_LLM_LSP_PROFILE=editor keeps only the last two.
// An options `wrapper` (argv prefix, e.g. systemd-run --scope) runs each server.
//
// The environment comes from the same project-environment resolver as the
// OpenCode adapter, from HARBOR_LLM_LSP_OPTIONS (a JSON file). It never
// approves an `.envrc`.
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { constants } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { createProjectEnvironments } from "./project-environment.mjs";

const execFileAsync = promisify(execFile);

// OpenCode built-ins that Harbor declares without `extensions`.
// ponytail: only the bare built-ins Harbor emits today; add a row when a profile adds one.
const BUILTIN_EXTENSIONS = { rust: [".rs"], nixd: [".nix"] };

function parseJsonc(text) {
  let json = "";
  let previous;
  let pendingComma = false;
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (char === "/" && text[i + 1] === "/") {
      i += 2;
      while (i < text.length && text[i] !== "\n" && text[i] !== "\r") i++;
      json += " ";
      i--;
      continue;
    }
    if (char === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end < 0) throw new Error("unterminated block comment");
      json += " ";
      i = end + 1;
      continue;
    }
    if (" \t\n\r".includes(char)) {
      json += char;
      continue;
    }
    if (pendingComma && char !== "}" && char !== "]") json += ",";
    pendingComma =
      char === "," && previous !== undefined && !"{[,:".includes(previous);
    if (!pendingComma) {
      if (char === '"') {
        const start = i++;
        while (i < text.length && text[i] !== '"') {
          i += text[i] === "\\" ? 2 : 1;
        }
        json += text.slice(start, i + 1);
      } else {
        json += char;
      }
    }
    previous = char;
  }
  if (pendingComma) json += ",";
  return JSON.parse(json);
}

function lspOf(text, source) {
  if (text === undefined) return undefined;
  let lsp;
  try {
    lsp = parseJsonc(text)?.lsp;
  } catch (error) {
    console.error(`harbor-llm-lsp: ignoring ${source}: ${error.message}`);
    return undefined;
  }
  return lsp === false || isObject(lsp) ? lsp : undefined;
}

// Later layers override fields, not whole server entries.
function mergeLspState(layers) {
  const merged = new Map();
  let allDisabled = false;
  for (const layer of layers) {
    if (layer === false) {
      merged.clear();
      allDisabled = true;
      continue;
    }
    if (!isObject(layer)) continue;
    allDisabled = false;
    for (const [name, entry] of Object.entries(layer)) {
      if (entry === false || isObject(entry)) {
        merged.set(name, {
          ...merged.get(name),
          ...(entry === false ? { disabled: true } : entry),
        });
      }
    }
  }
  const servers = new Map();
  const disabled = new Set();
  for (const [name, entry] of merged) {
    if (entry.disabled) {
      disabled.add(name);
      continue;
    }
    const extensions = entry.extensions ?? BUILTIN_EXTENSIONS[name];
    if (
      !Array.isArray(entry.command) ||
      !entry.command.length ||
      !extensions?.length
    ) {
      console.error(
        `harbor-llm-lsp: skipping ${name}: needs a command and extensions`,
      );
      continue;
    }
    servers.set(name, {
      command: entry.command,
      extensions,
      ...(entry.env && { env: entry.env }),
      ...(entry.initialization && { initialization: entry.initialization }),
    });
  }
  return { servers: Object.fromEntries(servers), disabled, allDisabled };
}

export function mergeLsp(...layers) {
  return mergeLspState(layers).servers;
}

// What agents need from a server: diagnostics and navigation for files they
// edit on disk, without background indexing, inlay hints, or unbounded caches
// they never read.
const PYTHON_AGENT_ANALYSIS = {
  autoSearchPaths: true,
  diagnosticMode: "openFilesOnly",
  useLibraryCodeForTypes: true,
  exclude: [
    "**/projects",
    "**/target",
    "**/node_modules",
    "**/.venv",
    "**/__pycache__",
  ],
};

export const AGENT_DEFAULTS = {
  rust: {
    // Agents run `cargo check` themselves, under admission; flycheck would
    // contend for the target dir inside the LSP's memory limit.
    checkOnSave: false,
    cachePriming: { enable: false },
    // Agents write files without didChange.
    files: {
      watcher: "server",
      excludeDirs: [".git", "target", ".direnv", "node_modules", "projects"],
    },
    // Cap salsa's in-memory query cache so large workspaces stay bounded.
    lru: { capacity: 64 },
    cargo: { buildScripts: { rebuildOnSave: false } },
    lens: { enable: false },
    numThreads: 4,
  },
  typescript: {
    maxTsServerMemory: 1536,
    tsserver: { disableAutomaticTypingAcquisition: true },
    preferences: {
      includeInlayParameterNameHints: "none",
      includeInlayParameterNameHintsWhenArgumentMatchesName: false,
      includeInlayFunctionParameterTypeHints: false,
      includeInlayVariableTypeHints: false,
      includeInlayPropertyDeclarationTypeHints: false,
      includeInlayFunctionLikeReturnTypeHints: false,
      includeInlayEnumMemberValueHints: false,
    },
  },
  basedpyright: {
    basedpyright: { analysis: PYTHON_AGENT_ANALYSIS },
  },
  pyright: {
    python: { analysis: PYTHON_AGENT_ANALYSIS },
  },
  gopls: {
    memoryMode: "DegradeClosed",
    staticcheck: false,
  },
};

const AGENT_DEFAULT_ALIASES = {
  "rust-analyzer": "rust",
  "typescript-language-server": "typescript",
  go: "gopls",
};

export function agentDefaultsFor(name) {
  return AGENT_DEFAULTS[AGENT_DEFAULT_ALIASES[name] ?? name];
}

const LSPMUX_SUPPORTED_SERVERS = new Set(["rust-analyzer"]);
const LSPMUX_STATUS_TIMEOUT_MS = 1000;

function findExecutableOnPath(binary, envPath) {
  if (!binary || !envPath) return null;
  for (const dir of envPath.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

/**
 * Wrap a supported server command through a running `lspmux` daemon so
 * concurrent agent and editor sessions share one server per (binary, root).
 * Returns `{ argv, env, multiplexed }` and falls back cleanly when lspmux is
 * disabled, missing, or stopped.
 */
export async function resolveLspmuxCommand(command, options = {}, env = {}) {
  const passthrough = { argv: command, env: {}, multiplexed: false };
  if (!Array.isArray(command) || !command.length) return passthrough;
  if (
    env.HARBOR_LLM_LSP_DISABLE_LSPMUX === "1" ||
    env.HARBOR_LLM_LSP_DISABLE_LSPMUX === "true" ||
    process.env.HARBOR_LLM_LSP_DISABLE_LSPMUX === "1" ||
    process.env.HARBOR_LLM_LSP_DISABLE_LSPMUX === "true"
  ) {
    return passthrough;
  }
  const base = path.basename(command[0]).replace(/\.exe$/i, "");
  if (!LSPMUX_SUPPORTED_SERVERS.has(base)) return passthrough;
  const lspmux =
    (typeof options.lspmux === "string" &&
    options.lspmux &&
    existsSync(options.lspmux)
      ? options.lspmux
      : null) ?? findExecutableOnPath("lspmux", env.PATH ?? process.env.PATH);
  if (!lspmux) return passthrough;
  try {
    await execFileAsync(lspmux, ["status"], {
      env,
      timeout: LSPMUX_STATUS_TIMEOUT_MS,
      windowsHide: true,
    });
  } catch {
    return passthrough;
  }
  const extraArgs = command.slice(1);
  return {
    argv: [lspmux, "client", ...(extraArgs.length ? ["--", ...extraArgs] : [])],
    env: { LSPMUX_SERVER: command[0] },
    multiplexed: true,
  };
}

const isObject = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
export function merge(base, over) {
  if (!isObject(base) || !isObject(over))
    return over === undefined ? base : over;
  const merged = { ...base };
  for (const [key, value] of Object.entries(over))
    merged[key] = merge(base[key], value);
  return merged;
}

// Rewrites the client's first message when it is `initialize`, then pipes the
// rest untouched.
export function injectInitialize(input, output, options) {
  let buffer = Buffer.alloc(0);
  const flush = () => {
    input.off("data", onData);
    input.off("end", onEnd);
    output.write(buffer);
    input.pipe(output);
  };
  const onEnd = () => output.end(buffer);
  const onData = (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    const end = buffer.indexOf("\r\n\r\n");
    if (end < 0) return;
    const length = Number(
      /(?:^|\r\n)content-length:[ \t]*(\d+)[ \t]*(?:\r\n|$)/i.exec(
        buffer.subarray(0, end).toString(),
      )?.[1],
    );
    if (!Number.isInteger(length)) return flush();
    const start = end + 4;
    if (buffer.length < start + length) return;
    let message;
    try {
      message = JSON.parse(buffer.subarray(start, start + length).toString());
    } catch {
      return flush();
    }
    if (message?.method !== "initialize") return flush();
    message.params = {
      ...message.params,
      initializationOptions: merge(
        options,
        message.params?.initializationOptions,
      ),
    };
    const body = Buffer.from(JSON.stringify(message));
    buffer = Buffer.concat([
      Buffer.from(`Content-Length: ${body.length}\r\n\r\n`),
      body,
      buffer.subarray(start + length),
    ]);
    flush();
  };
  input.on("data", onData);
  input.on("end", onEnd);
}

export function pick(servers, selectors) {
  for (const selector of selectors) {
    if (!selector.startsWith(".")) {
      if (Object.hasOwn(servers, selector))
        return [selector, servers[selector]];
      continue;
    }
    const found = Object.entries(servers).find(([, server]) =>
      server.extensions.includes(selector),
    );
    if (found) return found;
  }
  return undefined;
}

const PROJECT_CONFIGS = [
  "opencode.json",
  "opencode.jsonc",
  ".opencode/opencode.json",
  ".opencode/opencode.jsonc",
];

// Match nix/lsp.nix's shim selector priority, not the project's key order.
const OMP_BUILTIN_SELECTORS = [
  ["rust-analyzer", ["rust", "rust-analyzer"]],
  ["nixd", ["nixd"]],
  ["basedpyright", ["basedpyright"]],
  ["pyright", ["pyright"]],
  ["ruff", ["ruff"]],
  ["clangd", ["clangd", "c", "cpp"]],
  ["zls", ["zls", "zig"]],
  ["gopls", ["gopls", "go"]],
  ["typescript-language-server", ["typescript-language-server", "typescript"]],
  ["svelte", ["svelte"]],
  ["vue-language-server", ["vue-language-server", "vue"]],
  ["hls", ["hls", "haskell"]],
  ["ocamllsp", ["ocamllsp", "ocaml"]],
  ["elixirls", ["elixirls", "elixir"]],
  ["jdtls", ["jdtls", "java"]],
  ["kotlin-lsp", ["kotlin-lsp", "kotlin"]],
  ["metals", ["metals", "scala"]],
  ["solargraph", ["solargraph", "ruby"]],
  ["lua-language-server", ["lua-language-server", "lua"]],
  ["terraformls", ["terraformls", "terraform"]],
  ["dartls", ["dartls", "dart"]],
  ["texlab", ["texlab", "tex"]],
  ["sourcekit-lsp", ["sourcekit-lsp", "swift"]],
  ["intelephense", ["intelephense", "php"]],
  ["omnisharp", ["omnisharp", "csharp"]],
];
const aliasToOmpId = new Map(
  OMP_BUILTIN_SELECTORS.flatMap(([id, selectors]) =>
    selectors.map((name) => [name, id]),
  ),
);

const insideDir = (parent, child) =>
  child === parent || child.startsWith(`${parent}${path.sep}`);

function cleanBaseline(env) {
  const baseline = { ...env };
  delete baseline.OPENCODE_CONFIG_CONTENT;
  return baseline;
}

export async function resolveLsp(
  dir,
  environments,
  { requireLocalEnvrc = false, signal } = {},
) {
  const cwd = path.resolve(dir);
  // An unavailable environment does not hide the project's file configuration.
  // No session: shell selection never applies, so the project default does.
  let project;
  try {
    project = await environments.resolve({
      sessionID: "harbor-llm-lsp",
      cwd,
      requireLocalEnvrc,
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    console.error(
      `harbor-llm-lsp: project environment unavailable in ${cwd}: ${error.message}`,
    );
    const discovered =
      typeof environments.projectAt === "function"
        ? await environments.projectAt(cwd).catch(() => null)
        : null;
    project = {
      flake: discovered?.flake ?? false,
      root: discovered?.root ?? null,
      cwd: discovered?.cwd ?? cwd,
      covered: discovered?.covered ?? false,
      fallback: error.message,
      env: cleanBaseline(process.env),
    };
  }
  // A covered root without flake.nix is only the trust boundary, not the project.
  const root =
    project.flake && project.root ? project.root : (project.cwd ?? cwd);
  const trusted = Boolean(
    project.covered &&
    project.fallback === null &&
    project.envrc &&
    insideDir(root, project.envrc),
  );
  const layers = [];
  for (const file of PROJECT_CONFIGS) {
    try {
      layers.push(
        lspOf(
          await readFile(path.join(root, file), { encoding: "utf8", signal }),
          file,
        ),
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  layers.push(
    lspOf(project.env.OPENCODE_CONFIG_CONTENT, "OPENCODE_CONFIG_CONTENT"),
  );
  return { cwd, root, env: project.env, trusted, ...mergeLspState(layers) };
}

// Detect changes to the server `serve` would run. Direnv bookkeeping moves
// with file mtimes alone, so it stays out of the comparison.
function serverFingerprint(env, server) {
  const effective = Object.entries({ ...env, ...server.env }).filter(
    ([name]) => !name.startsWith("DIRENV_"),
  );
  return createHash("sha256")
    .update(
      JSON.stringify([
        server.command,
        effective,
        server.initialization ?? null,
      ]),
    )
    .digest("hex");
}

function formatOmpConfig({
  cwd,
  env,
  trusted,
  servers,
  disabled,
  allDisabled,
}) {
  if (allDisabled) return { disabled: true };
  const ompServers = Object.create(null);
  if (trusted) {
    const shimsDir = process.env.HARBOR_LLM_OMP_SHIMS;
    const cliPath = process.env.HARBOR_LLM_LSP_CLI;
    const claimed = new Set();
    const direct = (harborName) => {
      const args = ["serve", "--trusted-only", harborName, cwd];
      if (!cliPath) args.unshift(fileURLToPath(import.meta.url));
      return { command: cliPath ?? process.execPath, args };
    };
    const metadata = (server) => ({
      fileTypes: server.extensions,
      rootMarkers: ["."],
      fingerprint: serverFingerprint(env, server),
    });
    for (const [ompId, selectors] of OMP_BUILTIN_SELECTORS) {
      const harborName = selectors.find((name) => Object.hasOwn(servers, name));
      if (harborName === undefined) continue;
      claimed.add(harborName);
      const shim = shimsDir && path.join(shimsDir, ompId);
      ompServers[ompId] = {
        ...(shim && existsSync(shim) ? { command: shim } : direct(harborName)),
        ...metadata(servers[harborName]),
      };
    }
    for (const [harborName, server] of Object.entries(servers)) {
      if (claimed.has(harborName)) continue;
      let ompId = harborName;
      // Rust's alias can claim the canonical ID before its namesake.
      if (Object.hasOwn(ompServers, ompId)) {
        do {
          ompId += "-harbor";
        } while (
          Object.hasOwn(servers, ompId) ||
          Object.hasOwn(ompServers, ompId)
        );
      }
      ompServers[ompId] = { ...direct(harborName), ...metadata(server) };
    }
  }
  for (const harborName of disabled) {
    const ompId = aliasToOmpId.get(harborName) ?? harborName;
    if (!Object.hasOwn(ompServers, ompId))
      ompServers[ompId] = { disabled: true };
  }
  return Object.keys(ompServers).length ? { servers: ompServers } : {};
}

const PROCESS_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

async function main([command, ...args]) {
  const options = JSON.parse(
    await readFile(process.env.HARBOR_LLM_LSP_OPTIONS, "utf8"),
  );
  // Without roots no `.envrc` may run: every lookup falls back to the committed file.
  const environments = options.roots?.length
    ? createProjectEnvironments({
        ...options,
        direnvApproval: "manual",
        baseline: cleanBaseline(process.env),
      })
    : {
        resolve: async () => {
          throw new Error("no lsp.roots configured");
        },
      };
  const resolveProject = async (dir, requireLocalEnvrc) => {
    const controller = new AbortController();
    const { signal } = controller;
    const cancel = () => controller.abort();
    for (const name of PROCESS_SIGNALS) process.on(name, cancel);
    try {
      const project = await resolveLsp(dir ?? process.cwd(), environments, {
        requireLocalEnvrc,
        signal,
      });
      signal.throwIfAborted();
      return project;
    } finally {
      for (const name of PROCESS_SIGNALS) process.off(name, cancel);
    }
  };
  if (command === "list") {
    const { env, servers } = await resolveProject(args[0]);
    for (const server of Object.values(servers))
      server.fingerprint = serverFingerprint(env, server);
    process.stdout.write(`${JSON.stringify(servers)}\n`);
    return;
  }
  if (command === "omp") {
    const config = formatOmpConfig(await resolveProject(args[0], true));
    process.stdout.write(`${JSON.stringify(config)}\n`);
    return;
  }
  const usage =
    "usage: harbor-llm-lsp list [DIR] | omp [DIR] | serve [--trusted-only] SELECTOR[,...] [DIR]";
  if (command !== "serve") throw new Error(usage);
  const trustedOnly = args[0] === "--trusted-only";
  const [selectorArg, dir, ...extra] = trustedOnly ? args.slice(1) : args;
  if (
    !selectorArg ||
    selectorArg.startsWith("--") ||
    dir?.startsWith("--") ||
    extra.length
  )
    throw new Error(usage);
  const { root, env, trusted, servers, disabled, allDisabled } =
    await resolveProject(dir, trustedOnly);
  if (allDisabled) throw new Error(`Harbor LSP is disabled in ${root}`);
  if (trustedOnly && !trusted)
    throw new Error(`project is not trusted for Harbor LSP in ${root}`);
  const selectors = selectorArg.split(",");
  const [name, server] = pick(servers, selectors) ?? [];
  if (!server) {
    const blocked = selectors.find(
      (selector) => !selector.startsWith(".") && disabled.has(selector),
    );
    if (blocked)
      throw new Error(`Harbor LSP server ${blocked} is disabled in ${root}`);
    throw new Error(`no Harbor LSP server for ${selectorArg} in ${root}`);
  }
  const initialization =
    process.env.HARBOR_LLM_LSP_PROFILE === "editor"
      ? server.initialization
      : merge(agentDefaultsFor(name), server.initialization);
  const effectiveEnv = server.env ? { ...env, ...server.env } : env;
  const mux = await resolveLspmuxCommand(server.command, options, effectiveEnv);
  // The wrapper is a user-systemd scope: without a user bus (a sandboxed
  // harness) it cannot start, and a server run directly beats none. A client
  // routed through lspmux is a thin proxy; lspmux owns the server process.
  const socket =
    /unix:path=([^,;]+)/.exec(env.DBUS_SESSION_BUS_ADDRESS ?? "")?.[1] ??
    (env.XDG_RUNTIME_DIR && path.join(env.XDG_RUNTIME_DIR, "bus"));
  const bus = Boolean(socket) && existsSync(socket);
  const argv = [
    ...(!mux.multiplexed && bus ? (options.wrapper ?? []) : []),
    ...mux.argv,
  ];
  const childEnv = mux.multiplexed
    ? { ...effectiveEnv, ...mux.env }
    : effectiveEnv;
  // stdout carries the protocol: the server owns it from here.
  const child = spawn(argv[0], argv.slice(1), {
    cwd: root,
    env: childEnv,
    stdio: initialization ? ["pipe", "inherit", "inherit"] : "inherit",
  });
  if (initialization) {
    // A server that exits mid-write must still report its own exit status.
    child.stdin.on("error", () => process.stdin.unpipe(child.stdin));
    injectInitialize(process.stdin, child.stdin, initialization);
  }
  for (const signal of PROCESS_SIGNALS)
    process.on(signal, () => child.kill(signal));
  child.on("error", (error) => {
    console.error(`harbor-llm-lsp: cannot start ${name}: ${error.message}`);
    process.exit(127);
  });
  child.on("exit", (code, signal) =>
    process.exit(code ?? 128 + constants.signals[signal]),
  );
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(`harbor-llm-lsp: ${error.message}`);
    process.exit(1);
  });
}
