import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { rmSync } from "node:fs";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  AGENT_DEFAULTS,
  agentDefaultsFor,
  injectInitialize,
  mergeLsp,
  pick,
  resolveLsp,
  resolveLspmuxCommand,
} from "../src/lsp.mjs";
import { PassThrough } from "node:stream";
import { createProjectEnvironments } from "../src/project-environment.mjs";

const cli = fileURLToPath(new URL("../src/lsp.mjs", import.meta.url));
const exec = promisify(execFile);
const ambient = JSON.stringify({
  lsp: { ambient: { command: ["ambient"], extensions: [".ambient"] } },
});

async function fixture(t) {
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "harbor-lsp-")),
  );
  t.after(() => rm(root, { recursive: true, force: true }));
  const project = path.join(root, "project");
  await mkdir(path.join(project, ".opencode"), { recursive: true });
  const env = {
    ...process.env,
    HARBOR_LLM_LSP_OPTIONS: path.join(root, "options.json"),
    XDG_CONFIG_HOME: path.join(root, "config"),
    XDG_DATA_HOME: path.join(root, "data"),
    OPENCODE_CONFIG_CONTENT: ambient,
  };
  delete env.DIRENV_CONFIG;
  delete env.HARBOR_LLM_LSP_CLI;
  delete env.HARBOR_LLM_OMP_SHIMS;
  await writeFile(env.HARBOR_LLM_LSP_OPTIONS, "{}");
  return {
    root,
    project,
    env,
    run: (...args) =>
      exec(process.execPath, [cli, ...args], { cwd: project, env }),
    write: (file, body) => writeFile(path.join(project, file), body),
  };
}

async function configureTrustFixture(t) {
  const state = await fixture(t);
  const { root, env } = state;
  const options = {
    roots: [root],
    direnv: process.env.DIRENV_BIN,
    nix: process.env.NIX_BIN,
    system: "x86_64-linux",
  };
  await writeFile(env.HARBOR_LLM_LSP_OPTIONS, JSON.stringify(options));
  return { ...state, options };
}

test("devshell entries outrank the committed file; disabled and incomplete entries drop", () => {
  const servers = mergeLsp(
    {
      rust: { command: ["rust-analyzer"] },
      taplo: { command: ["taplo", "lsp", "stdio"], extensions: [".toml"] },
      pyright: { command: ["pyright"], extensions: [".py"] },
    },
    {
      rust: { command: ["/store/rust-analyzer"] },
      pyright: { disabled: true },
      basedpyright: { command: ["basedpyright"], extensions: [".py"] },
      bare: { command: ["bare"] },
    },
  );
  assert.deepEqual(Object.keys(servers), ["rust", "taplo", "basedpyright"]);
  assert.deepEqual(servers.rust, {
    command: ["/store/rust-analyzer"],
    extensions: [".rs"],
  });
  assert.deepEqual(pick(servers, [".js", ".py"])?.[0], "basedpyright");
  assert.deepEqual(pick(servers, ["taplo"])?.[0], "taplo");
  assert.equal(pick(servers, [".go"]), undefined);
});

test("JSONC preserves strings and ignores malformed files with a warning", async (t) => {
  const { run, write } = await fixture(t);
  const literal = 'http://example.test/*,]} "quoted" \\';
  await write(
    ".opencode/opencode.jsonc",
    `// Project config
    {"lsp": {
      "jsonc": {
        "command": ["server", ${JSON.stringify(literal)}, /* before array end */ ],
        "extensions": [".x", // before array end
        ],
      }, /* before object end */
    },}`,
  );
  await write("opencode.jsonc", '{"lsp":{"broken":{}}} /* unterminated');
  await write("opencode.json", '{"lsp":{"alsoBroken":{"command":[,]}}}');
  const { stdout, stderr } = await run("list");
  assert.deepEqual(Object.keys(JSON.parse(stdout)), ["jsonc"]);
  assert.deepEqual(JSON.parse(stdout).jsonc.command, ["server", literal]);
  assert.match(stderr, /ignoring opencode\.jsonc: unterminated block comment/);
  assert.match(stderr, /ignoring opencode\.json:/);
});

test("project files and shell config merge in order, preserving lower fields", async (t) => {
  const { project, write } = await fixture(t);
  const files = [
    "opencode.json",
    "opencode.jsonc",
    ".opencode/opencode.json",
    ".opencode/opencode.jsonc",
  ];
  const layers = [
    {
      rust: { command: ["first"], env: { layer: "first" } },
      gone: { command: ["gone"], extensions: [".gone"] },
      revived: { command: ["revived"], extensions: [".revived"] },
    },
    { rust: { command: ["second"], env: { layer: "second" } }, revived: false },
    { rust: { env: { layer: "third" }, initialization: { layer: "third" } } },
    {
      rust: { initialization: { layer: "fourth" }, extensions: [".fourth"] },
      gone: { disabled: true },
    },
  ];
  for (const [i, file] of files.entries())
    await write(file, JSON.stringify({ lsp: layers[i] }));
  const env = {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      lsp: {
        rust: { extensions: [".shell"] },
        revived: { disabled: false },
        off: false,
      },
    }),
  };
  const result = await resolveLsp(project, { resolve: async () => ({ env }) });
  assert.deepEqual(result.servers, {
    rust: {
      command: ["second"],
      env: { layer: "third" },
      initialization: { layer: "fourth" },
      extensions: [".shell"],
    },
    revived: { command: ["revived"], extensions: [".revived"] },
  });
  assert.deepEqual(result.disabled, new Set(["gone", "off"]));
});

test("ambient LSP config is absent when roots are unset or resolution throws", async (t) => {
  const { project, run } = await fixture(t);
  assert.deepEqual(JSON.parse((await run("list")).stdout), {});
  const previous = process.env.OPENCODE_CONFIG_CONTENT;
  process.env.OPENCODE_CONFIG_CONTENT = ambient;
  t.after(() => {
    if (previous === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = previous;
  });
  const resolved = await resolveLsp(project, {
    resolve() {
      throw new Error("unavailable");
    },
  });
  assert.deepEqual(resolved.servers, {});
  assert.equal(resolved.env.OPENCODE_CONFIG_CONTENT, undefined);
});

test(
  "ambient LSP config stays out of approved direnv and uncovered projects",
  {
    skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN,
  },
  async (t) => {
    const { root, project, env, run, write } = await fixture(t);
    await writeFile(
      env.HARBOR_LLM_LSP_OPTIONS,
      JSON.stringify({
        roots: [project],
        direnv: process.env.DIRENV_BIN,
        nix: process.env.NIX_BIN,
        system: "x86_64-linux",
      }),
    );
    await write(".envrc", "export HARBOR_LSP_TEST=approved\n");
    await exec(process.env.DIRENV_BIN, ["allow", project], { env });
    assert.deepEqual(JSON.parse((await run("list")).stdout), {});
    assert.deepEqual(JSON.parse((await run("list", root)).stdout), {});
    await write(
      "opencode.json",
      JSON.stringify({
        lsp: {
          chosen: {
            command: [
              process.execPath,
              "-p",
              "[process.env.HARBOR_LSP_TEST, process.env.OPENCODE_CONFIG_CONTENT].join(':')",
            ],
            extensions: [".x"],
          },
        },
      }),
    );
    const served = await run("serve", "--trusted-only", "chosen");
    assert.equal(served.stdout.trim(), "approved:");
  },
);

test("serve selects configured servers and reports disabled or missing selectors", async (t) => {
  const { run, write } = await fixture(t);
  await write(
    "opencode.json",
    JSON.stringify({
      lsp: {
        chosen: {
          command: [process.execPath, "-p", '"harbor"'],
          extensions: [".x"],
        },
        blocked: { disabled: true },
      },
    }),
  );
  assert.equal((await run("serve", "blocked,.x")).stdout.trim(), "harbor");
  await assert.rejects(
    run("serve", ".xmissing,blocked"),
    (error) =>
      error.code === 1 &&
      !error.stdout &&
      /Harbor LSP server blocked is disabled/.test(error.stderr),
  );
  await assert.rejects(run("serve", "missing"), /no Harbor LSP server/);
});

test("global LSP disable clears earlier servers and blocks serving until re-enabled", async (t) => {
  const { run, write } = await fixture(t);
  const server = {
    command: [process.execPath, "-p", '"harbor"'],
    extensions: [".x"],
  };
  assert.deepEqual(mergeLsp({ old: server }, false), {});
  await write("opencode.json", JSON.stringify({ lsp: { old: server } }));
  await write("opencode.jsonc", '{"lsp": false}');
  await write(".opencode/opencode.json", '{"theme": "default"}');
  assert.equal((await run("omp")).stdout, '{"disabled":true}\n');
  for (const flags of [[], ["--trusted-only"]]) {
    await assert.rejects(
      run("serve", ...flags, "old"),
      (error) => !error.stdout && /Harbor LSP is disabled/.test(error.stderr),
    );
  }
  await write(
    ".opencode/opencode.jsonc",
    JSON.stringify({ lsp: { new: server } }),
  );
  assert.deepEqual(Object.keys(JSON.parse((await run("list")).stdout)), [
    "new",
  ]);
  assert.equal((await run("serve", "new")).stdout.trim(), "harbor");
  await assert.rejects(run("serve", "old"), /no Harbor LSP server/);
});

test(
  "CLI signals cancel direnv preparation and kill its descendants",
  {
    skip:
      process.platform !== "linux" ||
      !process.env.DIRENV_BIN ||
      !process.env.NIX_BIN,
  },
  async (t) => {
    const { project, env, write } = await fixture(t);
    await writeFile(
      env.HARBOR_LLM_LSP_OPTIONS,
      JSON.stringify({
        roots: [project],
        direnv: process.env.DIRENV_BIN,
        nix: process.env.NIX_BIN,
        system: "x86_64-linux",
      }),
    );
    await write("flake.nix", "{ outputs = _: {}; }");
    const marker = path.join(project, "ready");
    await write(
      ".envrc",
      `"${process.execPath}" -e 'require("node:fs").writeFileSync("ready.tmp", String(process.pid)); require("node:fs").renameSync("ready.tmp", "ready"); setInterval(() => {}, 1000)'`,
    );
    await exec(process.env.DIRENV_BIN, ["allow", project], { env });
    const alive = async (pid) => {
      try {
        const status = await readFile(`/proc/${pid}/stat`, "utf8");
        return status[status.lastIndexOf(")") + 2] !== "Z";
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        return false;
      }
    };
    for (const [signal, args] of [
      ["SIGTERM", ["omp"]],
      ["SIGINT", ["list"]],
      ["SIGHUP", ["serve", "--trusted-only", "rust"]],
    ]) {
      await t.test(`${signal}: ${args[0]}`, async () => {
        const child = spawn(process.execPath, [cli, ...args], {
          cwd: project,
          env,
        });
        const closed = once(child, "close", {
          signal: AbortSignal.timeout(8000),
        });
        closed.catch(() => {});
        let stdout = "",
          stderr = "",
          pid;
        child.stdout
          .setEncoding("utf8")
          .on("data", (chunk) => (stdout += chunk));
        child.stderr
          .setEncoding("utf8")
          .on("data", (chunk) => (stderr += chunk));
        try {
          const ready = AbortSignal.timeout(4000);
          while (pid === undefined) {
            try {
              pid = Number(
                await readFile(marker, { encoding: "utf8", signal: ready }),
              );
            } catch (error) {
              if (error.code !== "ENOENT") throw error;
              if (child.exitCode !== null) assert.fail(stderr);
              await delay(20, undefined, { signal: ready });
            }
          }
          assert.ok(await alive(pid));
          assert.ok(child.kill(signal));
          assert.deepEqual(
            await once(child, "exit", { signal: AbortSignal.timeout(2000) }),
            [1, null],
          );
          assert.deepEqual(await closed, [1, null]);
          assert.equal(stdout, "");
          assert.match(stderr, /cancelled/i);
          assert.equal(await alive(pid), false);
        } finally {
          child.kill("SIGKILL");
          if (pid !== undefined && (await alive(pid)))
            process.kill(pid, "SIGKILL");
          await rm(marker, { force: true });
        }
      });
    }
  },
);

test(
  "omp emits only configured servers and keeps built-in metadata on shim overrides",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { root, project, env, run, write } = await fixture(t);
    const sub = path.join(project, "sub");
    await mkdir(sub);
    await writeFile(
      env.HARBOR_LLM_LSP_OPTIONS,
      JSON.stringify({
        roots: [project],
        direnv: process.env.DIRENV_BIN,
        nix: process.env.NIX_BIN,
        system: "x86_64-linux",
      }),
    );
    await write("flake.nix", "{ outputs = _: {}; }");
    await write("sub/.envrc", "export HARBOR_LSP_TEST=approved\n");
    const server = (...extensions) => ({
      command: [
        process.execPath,
        "-p",
        "[process.cwd(), process.env.HARBOR_LSP_TEST].join(':')",
      ],
      extensions,
    });
    await write(
      "opencode.json",
      JSON.stringify({
        lsp: {
          rust: { command: ["rust-analyzer"], extensions: [".rs", ".ron"] },
          taplo: server(".toml"),
          pkl: server(".pkl"),
          basedpyright: server(".py"),
          ruff: server(".py"),
          pyright: { disabled: true },
        },
      }),
    );
    assert.deepEqual(JSON.parse((await run("omp", sub)).stdout), {
      servers: { pyright: { disabled: true } },
    });
    await exec(process.env.DIRENV_BIN, ["allow", sub], { env });
    const shims = path.join(root, "shims");
    env.HARBOR_LLM_OMP_SHIMS = shims;
    await mkdir(shims);
    for (const id of ["rust-analyzer", "basedpyright", "ruff"])
      await writeFile(path.join(shims, id), "", { mode: 0o755 });
    const listed = JSON.parse((await run("list", sub)).stdout);
    const fingerprint = (id) => {
      const value = listed[id].fingerprint;
      assert.match(value, /^[a-f0-9]{64}$/);
      return value;
    };
    const shim = (id, harborId = id) => ({
      command: path.join(shims, id),
      fileTypes: listed[harborId].extensions,
      rootMarkers: ["."],
      fingerprint: fingerprint(harborId),
    });
    const custom = (id, extension) => ({
      command: process.execPath,
      args: [cli, "serve", "--trusted-only", id, sub],
      fileTypes: [extension],
      rootMarkers: ["."],
      fingerprint: fingerprint(id),
    });
    assert.deepEqual(JSON.parse((await run("omp", project)).stdout), {
      servers: { pyright: { disabled: true } },
    });
    const config = JSON.parse((await run("omp", sub)).stdout);
    assert.deepEqual(config, {
      servers: {
        "rust-analyzer": shim("rust-analyzer", "rust"),
        basedpyright: shim("basedpyright"),
        ruff: shim("ruff"),
        pyright: { disabled: true },
        taplo: custom("taplo", ".toml"),
        pkl: custom("pkl", ".pkl"),
      },
    });
    const { command, args } = config.servers.taplo;
    assert.equal(
      (await exec(command, args, { cwd: root, env })).stdout.trim(),
      `${project}:approved`,
    );

    const taploHash = async (server) => {
      await write("opencode.json", JSON.stringify({ lsp: { taplo: server } }));
      return JSON.parse((await run("omp", sub)).stdout).servers.taplo
        .fingerprint;
    };
    const taplo = server(".toml");
    const base = fingerprint("taplo");
    assert.notEqual(await taploHash({ ...taplo, command: ["other"] }), base);
    assert.notEqual(
      await taploHash({ ...taplo, env: { HARBOR_LSP_TEST: "override" } }),
      base,
    );
    assert.notEqual(
      await taploHash({ ...taplo, initialization: { check: true } }),
      base,
    );
    assert.equal(
      await taploHash({ ...taplo, env: { DIRENV_HARBOR_LSP_TEST: "changed" } }),
      base,
    );
  },
);

test(
  "omp keeps the clangd shim's selector priority and preserves alias collisions",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { root, project, env, run, write } = await fixture(t);
    await writeFile(
      env.HARBOR_LLM_LSP_OPTIONS,
      JSON.stringify({
        roots: [project],
        direnv: process.env.DIRENV_BIN,
        nix: process.env.NIX_BIN,
        system: "x86_64-linux",
      }),
    );
    await write(".envrc", "export HARBOR_LSP_TEST=approved\n");
    await exec(process.env.DIRENV_BIN, ["allow", project], { env });
    const shims = path.join(root, "shims");
    await mkdir(shims);
    const shim = path.join(shims, "clangd");
    await writeFile(shim, "", { mode: 0o755 });
    const c = { command: ["c"], extensions: [".c"] };
    const cpp = { command: ["cpp"], extensions: [".cpp"] };
    const rust = { command: ["rust"], extensions: [".rs"] };
    const rustAnalyzer = { command: ["other-rust"], extensions: [".ron"] };
    for (const aliases of [
      { c, cpp },
      { cpp, c },
    ]) {
      await write(
        "opencode.json",
        JSON.stringify({
          lsp: {
            ...aliases,
            rust,
            "rust-analyzer": rustAnalyzer,
            clangd: false,
          },
        }),
      );
      for (const shimsDir of [shims, undefined]) {
        if (shimsDir) env.HARBOR_LLM_OMP_SHIMS = shimsDir;
        else delete env.HARBOR_LLM_OMP_SHIMS;
        const listed = JSON.parse((await run("list")).stdout);
        const metadata = (name) => ({
          fileTypes: listed[name].extensions,
          rootMarkers: ["."],
          fingerprint: listed[name].fingerprint,
        });
        const direct = (name) => ({
          command: process.execPath,
          args: [cli, "serve", "--trusted-only", name, project],
          ...metadata(name),
        });
        assert.deepEqual(JSON.parse((await run("omp")).stdout).servers, {
          clangd: shimsDir ? { command: shim, ...metadata("c") } : direct("c"),
          cpp: direct("cpp"),
          "rust-analyzer": direct("rust"),
          "rust-analyzer-harbor": direct("rust-analyzer"),
        });
      }
    }
  },
);

test(
  "trusted-only honors root config but runs Harbor only after approval inside roots",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { root, project, env, run, write } = await fixture(t);
    const nested = path.join(project, "nested");
    const other = path.join(root, "other");
    await mkdir(nested);
    await mkdir(other);
    const options = {
      direnv: process.env.DIRENV_BIN,
      nix: process.env.NIX_BIN,
      system: "x86_64-linux",
    };
    const configure = (roots) =>
      writeFile(
        env.HARBOR_LLM_LSP_OPTIONS,
        JSON.stringify({ ...options, roots }),
      );
    const server = JSON.stringify({
      lsp: {
        chosen: {
          command: [
            process.execPath,
            "-p",
            'process.env.HARBOR_LSP_TEST ?? "unexpected Harbor"',
          ],
          extensions: [".x"],
        },
      },
    });
    await write("flake.nix", "{ outputs = _: {}; }");
    await write(".envrc", "export HARBOR_LSP_TEST=approved\n");
    await write("opencode.json", server);
    await configure([other]);
    assert.equal((await run("omp")).stdout, "{}\n");
    await assert.rejects(
      run("serve", "--trusted-only", "chosen"),
      /project is not trusted for Harbor LSP/,
    );

    await configure([project]);
    const environments = createProjectEnvironments({
      ...options,
      roots: [project],
      baseline: env,
      direnvApproval: "manual",
    });
    const resolved = await resolveLsp(nested, environments);
    assert.equal(resolved.root, project);
    assert.equal(resolved.trusted, false);
    assert.deepEqual(Object.keys(resolved.servers), ["chosen"]);
    const start = () => run("serve", "--trusted-only", "chosen", nested);
    await assert.rejects(start(), /project is not trusted for Harbor LSP/);
    assert.equal((await run("omp", nested)).stdout, "{}\n");
    await write("opencode.jsonc", '{"lsp": {"chosen": {"disabled": true}}}');
    assert.equal(
      (await run("omp", nested)).stdout,
      '{"servers":{"chosen":{"disabled":true}}}\n',
    );
    await write("opencode.jsonc", '{"lsp": false}');
    assert.equal((await run("omp", nested)).stdout, '{"disabled":true}\n');
    await assert.rejects(
      start(),
      (error) =>
        !error.stdout &&
        error.stderr.includes(`Harbor LSP is disabled in ${project}`),
    );

    await rm(path.join(project, "opencode.jsonc"));
    await exec(options.direnv, ["allow", project], { env });
    assert.equal((await start()).stdout.trim(), "approved");
    // Ordinary resolution still supports inherited environments.
    await write("nested/flake.nix", "{ outputs = _: {}; }");
    await write("nested/opencode.json", server);
    const inherited = await environments.resolve({
      cwd: nested,
      sessionID: "test",
    });
    assert.equal(inherited.env.HARBOR_LSP_TEST, "approved");
    assert.equal(inherited.envrc, path.join(project, ".envrc"));
    assert.deepEqual(
      Object.keys(JSON.parse((await run("list", nested)).stdout)),
      ["chosen"],
    );
    // OMP must neither run the ancestor nor consume its disabling overlay.
    const sentinel = path.join(project, "ancestor-ran");
    await write(
      ".envrc",
      `touch ancestor-ran\nexport OPENCODE_CONFIG_CONTENT='{"lsp":false}'\n`,
    );
    await exec(options.direnv, ["allow", project], { env });
    await write("nested/opencode.jsonc", '{"lsp":{"off":false}}');
    assert.deepEqual(JSON.parse((await run("omp", nested)).stdout), {
      servers: { off: { disabled: true } },
    });
    await assert.rejects(stat(sentinel), { code: "ENOENT" });
    await assert.rejects(
      start(),
      (error) =>
        !error.stdout &&
        error.stderr.includes(
          `project is not trusted for Harbor LSP in ${nested}`,
        ),
    );
    await assert.rejects(stat(sentinel), { code: "ENOENT" });
  },
);

test(
  "strict export rejects an approved and whitelisted ancestor after the local envrc disappears",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { root, project, env, options, write } =
      await configureTrustFixture(t);
    const config = path.join(env.XDG_CONFIG_HOME, "direnv");
    const local = path.join(project, ".envrc");
    const sentinel = path.join(root, "ancestor-ran");
    await mkdir(config, { recursive: true });
    await write(".envrc", "export LOCAL=approved\n");
    await writeFile(path.join(root, ".envrc"), ": > ancestor-ran\n");
    await writeFile(
      path.join(config, "direnv.toml"),
      `[whitelist]\nexact = [${JSON.stringify(root)}]\n`,
    );
    await exec(options.direnv, ["allow", root], { env });
    await exec(options.direnv, ["allow", project], { env });

    const environments = createProjectEnvironments({
      ...options,
      baseline: env,
      direnvApproval: "manual",
      onProgress({ phase, status }) {
        // After approval and immediately before spawning the locked export.
        if (
          phase === `${path.basename(options.direnv)} export` &&
          status === "preparing"
        )
          rmSync(local);
      },
    });
    await assert.rejects(
      environments.resolve({
        cwd: project,
        sessionID: "test",
        requireLocalEnvrc: true,
      }),
      { code: "PREPARATION_FAILED" },
    );
    await assert.rejects(stat(local), { code: "ENOENT" });
    await assert.rejects(stat(sentinel), { code: "ENOENT" });
  },
);

test(
  "strict export never runs an envrc whose approval was revoked while queued",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { root, project, env, options, write } =
      await configureTrustFixture(t);
    const local = path.join(project, ".envrc");
    const locks = path.join(root, "locks");
    const digest = createHash("sha256").update(project).digest("hex");
    const anchor = path.join(locks, `${digest}.lock`);
    await mkdir(locks, { mode: 0o700 });
    await writeFile(anchor, "", { mode: 0o600 });
    await write(".envrc", ": > local-ran\n");
    await exec(options.direnv, ["allow", local], { env });

    const holder = spawn("flock", [
      "--exclusive",
      anchor,
      process.execPath,
      "-e",
      'process.stdout.write("locked"); process.stdin.resume()',
    ]);
    const closed = once(holder, "close");
    closed.catch(() => {});
    try {
      const deadline = AbortSignal.timeout(5000);
      await once(holder.stdout, "data", { signal: deadline });
      const queued = Promise.withResolvers();
      const environments = createProjectEnvironments({
        ...options,
        baseline: env,
        direnvApproval: "manual",
        preparationLockDirectory: locks,
        onProgress({ phase, status }) {
          if (
            phase === `${path.basename(options.direnv)} export` &&
            status === "preparing"
          )
            queued.resolve();
        },
      });
      const capture = environments.resolve({
        cwd: project,
        sessionID: "test",
        requireLocalEnvrc: true,
        signal: deadline,
      });
      // The export has reached the held lock, after its initial approval.
      await Promise.race([
        queued.promise,
        capture.then(() => assert.fail("export skipped the held lock")),
      ]);
      await exec(options.direnv, ["block", local], { env, signal: deadline });
      holder.stdin.end();
      assert.deepEqual(await closed, [0, null]);
      await assert.rejects(capture, { name: "EnvironmentApprovalRequired" });
      await assert.rejects(stat(path.join(project, "local-ran")), {
        code: "ENOENT",
      });
    } finally {
      holder.stdin.end();
      await closed;
    }
  },
);

test(
  "approved dotenv does not grant Harbor LSP trust",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { project, env, options, run, write } =
      await configureTrustFixture(t);
    const config = path.join(env.XDG_CONFIG_HOME, "direnv");
    await mkdir(config, { recursive: true });
    await writeFile(
      path.join(config, "direnv.toml"),
      "[global]\nload_dotenv = true\n",
    );
    await write(".env", "DOTENV=approved\n");
    await write(
      "opencode.json",
      JSON.stringify({
        lsp: {
          chosen: {
            command: [
              process.execPath,
              "-e",
              'require("node:fs").writeFileSync("server-ran", "")',
            ],
            extensions: [".x"],
          },
        },
      }),
    );
    await exec(options.direnv, ["allow", project], { env });
    const { stdout } = await exec(options.direnv, ["status", "--json"], {
      cwd: project,
      env,
    });
    assert.deepEqual(JSON.parse(stdout).state.foundRC, {
      allowed: 0,
      path: path.join(project, ".env"),
    });
    assert.equal((await run("omp")).stdout, "{}\n");
    await assert.rejects(
      run("serve", "--trusted-only", "chosen"),
      /project is not trusted for Harbor LSP/,
    );
    await assert.rejects(stat(path.join(project, "server-ran")), {
      code: "ENOENT",
    });
  },
);

test(
  "strict LSP trusts a non-flake project through a symlink and retains direnv user config",
  { skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN },
  async (t) => {
    const { root, project, env, options, run, write } =
      await configureTrustFixture(t);
    const link = path.join(root, "alias");
    await symlink(project, link, "dir");
    env.DIRENV_CONFIG = path.join(root, "direnv's config");
    env.XDG_DATA_HOME = path.join(root, "direnv's data");
    const lib = path.join(env.DIRENV_CONFIG, "lib");
    await mkdir(lib, { recursive: true });
    await writeFile(
      path.join(env.DIRENV_CONFIG, "direnv.toml"),
      `[global]\nstrict_env = true\n[whitelist]\nexact = [${JSON.stringify(project)}]\n`,
    );
    await writeFile(
      path.join(lib, "fixture.sh"),
      "fixture() { export LIBRARY=loaded; }\n",
    );
    await writeFile(
      path.join(env.DIRENV_CONFIG, "direnvrc"),
      'export USER_RC="$DIRENV_CONFIG"\n',
    );
    await write(
      ".envrc",
      'fixture\n[[ $- == *u* ]] || exit 1\nexport DATA_SEEN="$XDG_DATA_HOME"\n',
    );
    const server = [
      process.execPath,
      "-p",
      "JSON.stringify([process.env.LIBRARY, process.env.USER_RC, process.env.DATA_SEEN, process.env.DIRENV_CONFIG, process.env.XDG_DATA_HOME])",
    ];
    await write(
      "opencode.json",
      JSON.stringify({
        lsp: { chosen: { command: server, extensions: [".x"] } },
      }),
    );
    const omp = JSON.parse((await run("omp", link)).stdout);
    assert.deepEqual(Object.keys(omp.servers), ["chosen"]);
    assert.deepEqual(
      JSON.parse((await run("serve", "--trusted-only", "chosen", link)).stdout),
      [
        "loaded",
        env.DIRENV_CONFIG,
        env.XDG_DATA_HOME,
        env.DIRENV_CONFIG,
        env.XDG_DATA_HOME,
      ],
    );
  },
);

test(
  "serve runs the devshell's server in the approved project environment",
  {
    skip: !process.env.DIRENV_BIN || !process.env.NIX_BIN,
  },
  async (t) => {
    const root = await realpath(
      await mkdtemp(path.join(tmpdir(), "harbor-lsp-serve-")),
    );
    t.after(() => rm(root, { recursive: true, force: true }));
    const env = {
      ...process.env,
      XDG_CONFIG_HOME: `${root}/config`,
      XDG_DATA_HOME: `${root}/data`,
      HARBOR_LLM_LSP_OPTIONS: `${root}/options.json`,
    };
    const project = `${root}/project`;
    await mkdir(`${project}/.opencode`, { recursive: true });
    // Echoes stdin with a variable only the project's .envrc sets.
    const echo = [
      process.execPath,
      "-e",
      'process.stdin.on("data", (d) => process.stdout.write(d + ":" + process.env.PROBE))',
    ];
    await writeFile(
      `${project}/.envrc`,
      `mkdir -p .direnv && touch .direnv/profile.rc\nwatch_file .direnv/profile.rc\nexport PROBE=approved\nexport OPENCODE_CONFIG_CONTENT='${JSON.stringify({ lsp: { echo: { command: echo, extensions: [".x"] } } })}'\n`,
    );
    await writeFile(
      `${project}/.opencode/opencode.jsonc`,
      JSON.stringify({
        lsp: { filed: { command: ["filed"], extensions: [".y"] } },
      }),
    );
    await writeFile(
      env.HARBOR_LLM_LSP_OPTIONS,
      JSON.stringify({
        roots: [root],
        direnv: process.env.DIRENV_BIN,
        nix: process.env.NIX_BIN,
        system: "x86_64-linux",
      }),
    );
    const list = async () =>
      JSON.parse(
        (
          await promisify(execFile)(process.execPath, [cli, "list", project], {
            env,
          })
        ).stdout,
      );

    // Unapproved: only the committed file applies.
    const unapproved = await list();
    assert.deepEqual(Object.keys(unapproved), ["filed"]);
    await promisify(execFile)(process.env.DIRENV_BIN, ["allow", project], {
      env,
    });
    const approved = await list();
    assert.deepEqual(Object.keys(approved), ["filed", "echo"]);
    // Same command, new environment: the fingerprint moves.
    assert.notEqual(approved.filed.fingerprint, unapproved.filed.fingerprint);
    // Like nix-direnv's retention, every load touches a watched file: direnv's
    // bookkeeping moves, the environment does not.
    await new Promise((resolve) => setTimeout(resolve, 1100));
    assert.equal((await list()).filed.fingerprint, approved.filed.fingerprint);

    const child = spawn(process.execPath, [cli, "serve", ".z,.x", project], {
      env,
      stdio: ["pipe", "pipe", "inherit"],
    });
    child.stdin.end("ping");
    let output = "";
    for await (const chunk of child.stdout) output += chunk;
    assert.equal(output, "ping:approved");
  },
);

test("serve merges the agent profile into initialize and passes the rest through", async () => {
  const frame = (message) => {
    const body = JSON.stringify(message);
    return `Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  };
  const input = new PassThrough();
  const output = new PassThrough();
  const project = { checkOnSave: true, cargo: { features: ["admin"] } };
  const client = { cachePriming: { numThreads: 2 } };
  injectInitialize(input, output, { ...AGENT_DEFAULTS.rust, ...project });
  const initialize = frame({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { initializationOptions: client },
  });
  const later = frame({ jsonrpc: "2.0", method: "initialized", params: {} });
  // Split mid-header to cover a message arriving in pieces; a look-alike
  // header must not be read as the length.
  const tricky = `X-Content-Length: 1\r\n${initialize}`;
  input.write(tricky.slice(0, 10));
  input.end(tricky.slice(10) + later);
  let text = "";
  for await (const chunk of output) text += chunk;
  const [header, rest] = text.split("\r\n\r\n", 2);
  const length = Number(/Content-Length: (\d+)/.exec(header)[1]);
  const options = JSON.parse(rest.slice(0, length)).params
    .initializationOptions;
  assert.equal(
    options.checkOnSave,
    true,
    "the project map outranks agent defaults",
  );
  assert.deepEqual(options.cargo.features, ["admin"]);
  assert.deepEqual(
    options.cachePriming,
    { enable: false, numThreads: 2 },
    "client options merge last",
  );
  assert.equal(options.files.watcher, "server");
  assert.equal(text.slice(header.length + 4 + length), later);
});

test("agentDefaultsFor resolves canonical names and aliases with memory bounds", () => {
  assert.deepEqual(agentDefaultsFor("rust-analyzer"), AGENT_DEFAULTS.rust);
  assert.equal(agentDefaultsFor("rust").lru.capacity, 64);
  assert.equal(agentDefaultsFor("rust").lens.enable, false);
  assert.equal(
    agentDefaultsFor("rust").cargo.buildScripts.rebuildOnSave,
    false,
  );
  assert.ok(agentDefaultsFor("rust").files.excludeDirs.includes("projects"));
  assert.deepEqual(
    agentDefaultsFor("typescript-language-server"),
    AGENT_DEFAULTS.typescript,
  );
  assert.equal(agentDefaultsFor("typescript").maxTsServerMemory, 1536);
  assert.equal(
    agentDefaultsFor("typescript").preferences.includeInlayParameterNameHints,
    "none",
  );
  assert.equal(
    agentDefaultsFor("basedpyright").basedpyright.analysis.diagnosticMode,
    "openFilesOnly",
  );
  assert.equal(agentDefaultsFor("go").memoryMode, "DegradeClosed");
  assert.equal(agentDefaultsFor("gopls").staticcheck, false);
  assert.equal(agentDefaultsFor("unknown-server"), undefined);
});

test("resolveLspmuxCommand wraps rust-analyzer only when lspmux is running and enabled", async (t) => {
  const dir = await realpath(
    await mkdtemp(path.join(tmpdir(), "harbor-lspmux-")),
  );
  t.after(() => rm(dir, { recursive: true, force: true }));
  const runningMux = path.join(dir, "lspmux-ok");
  const stoppedMux = path.join(dir, "lspmux-down");
  await writeFile(
    runningMux,
    `#!/bin/sh\n[ "$1" = "status" ] && exit 0\nexit 1\n`,
    { mode: 0o755 },
  );
  await writeFile(stoppedMux, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

  const ra = ["/nix/store/abc-rust/bin/rust-analyzer", "--log-file", "/tmp/x"];
  const wrapped = await resolveLspmuxCommand(ra, { lspmux: runningMux }, {});
  assert.equal(wrapped.multiplexed, true);
  assert.deepEqual(wrapped.argv, [
    runningMux,
    "client",
    "--",
    "--log-file",
    "/tmp/x",
  ]);
  assert.deepEqual(wrapped.env, { LSPMUX_SERVER: ra[0] });

  const noArgs = await resolveLspmuxCommand(
    ["/nix/store/abc-rust/bin/rust-analyzer"],
    { lspmux: runningMux },
    {},
  );
  assert.deepEqual(noArgs.argv, [runningMux, "client"]);

  const disabled = await resolveLspmuxCommand(
    ra,
    { lspmux: runningMux },
    { HARBOR_LLM_LSP_DISABLE_LSPMUX: "1" },
  );
  assert.equal(disabled.multiplexed, false);
  assert.deepEqual(disabled.argv, ra);

  const stopped = await resolveLspmuxCommand(ra, { lspmux: stoppedMux }, {});
  assert.equal(stopped.multiplexed, false);
  assert.deepEqual(stopped.argv, ra);

  const other = await resolveLspmuxCommand(
    ["/nix/store/abc-nixd/bin/nixd"],
    { lspmux: runningMux },
    {},
  );
  assert.equal(other.multiplexed, false);
});
