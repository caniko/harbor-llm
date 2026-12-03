# harbor-llm

## Shared execution contracts

The execution protocol, authenticated channel codecs and bounded native JSON
transport live in this component. See [execution transport](docs/execution-transport.md)
for APIs, wire compatibility, resource limits and consumer adoption requirements.

Generic harness integrations, starting with session/project-scoped dev-shell
switching in OpenCode. Language Harbors own compilers and their dev shells;
`harbor-meta` owns generic shell composition. Consumers supply project roots,
approval policy and backend configuration. Model serving and provider catalogs
belong to inference integrations, separate from this environment engine.

## MCP admission library

`harbor-llm/mcp-admission` and `harbor_llm.mcp_admission` provide the retained
provider-neutral ESM/TypeScript and Python admission contracts. Both use the
same canonical schemas and conformance vectors under `contracts/`. The private
package identities and versions remain `harbor-llm` at `0.1.0`; root release
owners use distinct `harbor-llm` and `harbor-llm-python` tag namespaces.

See [MCP admission](docs/mcp-admission.md) for the contract, consumer boundary,
and native verification commands. The MCP code and assets retain the MIT
license in `src/mcp-admission.LICENSE`.

## Skills

`skills/` holds agent skills in the shared `SKILL.md` format. Harbor's root
catalog declares each skill's framework requirements (for example `tex` and
`python`) and builds a bundle with that toolchain in `env/bin`. This component
owns only the skill content.

- `dataset-report`: completeness gate (`scripts/reconcile.py --self-test`),
  parallel small-model scouting directed by the dataset's metadata, and a
  LaTeX/PDF report built from `assets/report.tex`.

## Project environment contract

- No agent command is accepted or executed by the environment backend.
- An operator-installed registry names canonical project directories and exact
  dev-shell derivations. No `.envrc` evaluation or automatic approval occurs.
- Selection requests `harbor_dev_shell_prepare` permission for the exact
  `project:shell:/nix/store/...drv` identity, including cache hits. Preparation
  can realize dependencies and executes the trusted shell hook. It is not a
  read-only operation and does not activate NixOS or Home Manager.
- Bash commands are unchanged and still pass through the harness permission
  check before their child environment is resolved.
- Selection is isolated by session and project. Concurrent commands capture
  immutable selections. Conflicting switches fail instead of racing.
- Captured environments live only in process memory, scoped to the session.
  Clearing a selection restores normal harness/direnv behavior; deleting the
  session releases its captures. Preparation failures retain the previous shell.
- Only Linux and OpenCode's patched legacy `ShellTool` are supported. The V2
  core Bash implementation currently has no plugin environment hook and is
  unsupported. No fallback command runner is provided.

This is **not a sandbox**. Approved build scripts, hooks, binaries on PATH,
other plugins, and commands retain user authority. A trusted hook can read
mutable project files or perform side effects. Startup injection variables are
stripped from captured output, but this does not make an untrusted hook safe.
Permissions must not auto-allow `harbor_dev_shell_prepare` for arbitrary sources.
An agent with unrestricted writes to harness configuration could change policy;
that is outside the command prompt policy's security boundary.

## Approval and revisions

The registry is rendered by Home Manager into the Nix store. It has no agent-side
write or approve operation. Runtime approval is handled by OpenCode's ordinary
permission UI. New derivations produce distinct permission identities.

Editing a working tree does not silently update its registered shell. The
operator must evaluate and install a new registry to consume updated dev-shell
declarations/inputs. Code being compiled may remain dirty; the shell definition
remains pinned. There is no implicit "trust all future shell revisions" mode.

## Home Manager

### Project-direnv prototype for v2

`plugins/project-environment-prototype` is an **unconfigured feasibility
prototype**, not a replacement for the production adapter. It selects by
session and canonical flake root, discovers derivation-valued
`devShells.<system>` attributes, and runs the project's approved `.envrc` from
a clean, fixed baseline for each command. Selection does not edit project
files. Approval follows the operator-configured `direnvApproval` mode.

Owned projects can opt into named selection with an `.envrc` convention:

```bash
use flake ".#${PROJECT_DEV_SHELL:-default}"
export PROJECT_DEV_SHELL_ACTIVE="${PROJECT_DEV_SHELL:-default}"
```

Default/clear omits the selector; the project chooses its normal default.
The acknowledgement prevents silently ignoring a requested shell. Existing
`.envrc` exports/hooks remain authoritative. Unapproved files, failed captures,
missing choices and nix-direnv stale fallbacks reject the operation. Commands
capture the environment for their launch directory; a later `cd` does not
change it. Non-flake projects can use approved direnv but have no shell menu.

Coverage decides which environment applies, never whether a command may run.
A launch outside `roots`, or one whose discovered `.envrc` lies beyond the
configured boundary, uses the configured baseline without executing or
approving any `.envrc`, and reports `fallback` instead of failing. Inside the
boundary an ancestor `.envrc` applies to ordinary launches in nested
directories — including nested flakes that carry no `.envrc` of their own —
while the shell catalog comes from the nearest `flake.nix`. Explicit selection
never falls back and never inherits: it fails when the workdir is outside
`roots`, when no in-scope `.envrc` exists, and when the applicable `.envrc`
lives outside the selected flake root (an ancestor `.envrc` cannot acknowledge
another flake's shell name on its behalf). A rejected selection is not
recorded, and a previously selected project whose local `.envrc` is removed
rejects instead of silently redirecting to its ancestor.

The prototype now uses a **proposed upstream shell hook API** with native
`sessionID` and a preparation `AbortSignal`. It sets the invocation's environment
directly: no session-global environment swapping, no shell-tool replacement,
and no serialization of running foreground commands. Preparation alone is
serialized per session so pending manual approvals are not duplicated.
Identical concurrent exports also share one in-flight preparation across
sessions. Each waiter rechecks approval, the definition and watched inputs;
cancelling one waiter preserves the others. Completed environments remain
direnv-owned. For nix-direnv's watched profile body, freshness compares its
contents and retained target: refreshing GC-root timestamps cannot invalidate
an unchanged environment. Separate processes serialize exports sharing a nix-direnv layout
through persistent, private flock anchors. Pin `setsid` and `flock` executable
paths when configuring the Linux adapter.
Old upstream events lacking that context fail closed. Options are `roots`,
absolute `direnv`/`nix` paths, `system`, and a loopback `serverURL`; authentication
uses the managed backend's `OPENCODE_PASSWORD`. Operator slash commands are
`project-env-select` (`{"cwd":"/project","shell":"docs"}`) and
`project-env-clear` (`{"cwd":"/project"}`), and `project-env-retry`
(`{"cwd":"/project"}`) for an explicit retry of a blocked generation. Agent-side selection authorization
is not implemented by this prototype.

For a native `serve --service` backend, set `opencode` to the absolute v2
executable instead of exporting `OPENCODE_PASSWORD`. The plugin obtains the
credential with `opencode service get password` under the same isolated XDG
directories. Native v2 owns the 0600 credential file; neither Nix settings nor
project environments need to contain the password. This mode is not for a
foreground `serve` instance with an unrelated ephemeral password.

An isolated canary can supply `projectXdg` with absolute `XDG_CONFIG_HOME`,
`XDG_DATA_HOME`, `XDG_STATE_HOME`, and/or `XDG_CACHE_HOME` paths for project
preparation. This preserves the normal direnv/nix-direnv configuration and
approval database while the backend keeps its separate OpenCode storage.
Only these four keys are accepted; the backend process environment is unchanged.

Resolve, select and clear share one session preparation queue and approval
flow; a selection is committed only after successful preparation. Cancelling
a queued caller settles it promptly without cancelling its predecessor, and
the cancelled operation never starts later. Session deletion cancels preparation
and releases choices. A session move or plugin reload resets choices to project
defaults; environment snapshots and choices are not persisted. Plugin unload
aborts preparation and closes its lifecycle subscription. Running commands keep
their already-captured snapshots. Selection applies to the native shell hook;
other execution paths require their own supported integration.

`direnvApproval` accepts `"auto"` (the default) or `"manual"`. In auto mode,
preparing an environment automatically runs native `direnv allow` for a new or
changed `.envrc` within configured project roots, then rechecks trust before
exporting it. Explicit `direnv deny` remains blocked in either mode and uses
the manual approval flow. Native direnv trust is user-wide; shell choices are
still session-scoped. Command permissions are not bypassed. The same mode
applies to preparation during select and clear, not catalog listing.

Use `{"direnvApproval":"manual"}` to retain the approval form/retry workflow.
Invalid modes fail configuration validation. In both modes preparation is
**lazy**: changing `.envrc` alone does not
interrupt a session or request approval. Reads/edits remain available and an
already-running command finishes with its captured environment. The next
command that needs an unapproved environment waits on a v2 session form before
spawning. Other preparation in that session waits behind it; existing processes
continue and completed work is not replayed.

`preparationTimeoutMs` bounds direnv export (default 600000 ms / ten minutes,
maximum one hour). Approval/status checks remain bounded at ten seconds and
flake catalog evaluation at two minutes. Safe progress logs identify the phase,
launch directory, effective `.envrc`, trust state and preparation ID; failures
distinguish timeout, cancellation, buffer overflow, exit code and termination
signal without exposing hook output or environment values. Linux preparation
uses `setsid` (optionally an absolute configured `setsid` path) so cancellation
also terminates its helper processes. This does not cancel running commands.
An atomic nix-direnv cache replacement discards the first environment snapshot
and permits one additional bounded export. Source edits, in-place cache edits,
or a cache that keeps replacing itself still fail closed; commands are not replayed.

On Linux, `preparationAdmission = { amc, contract, memoryBytes }` optionally
routes exports and flake catalog evaluation through an absolute, operator-selected
AMC executable as `amc admission exec --queue --ready-token TOKEN`. It requires
AMC's `admissionQueueVersion = 1`, `admissionReadyVersion = 2` and
`admissionBackpressureVersion = 1`. The native contract owns RAM/swap limits,
queue capacity and cleanup; Harbor adds no resource scheduler. Resource waiting
has no implicit deadline and does not consume `preparationTimeoutMs`: that clock
begins only when the fresh token's native entry frame arrives on stderr. Progress
distinguishes `waiting` from `preparing`.

A result settles only with exactly one matching `TOKEN:complete:EXIT` proof seen
after entry. Pre-entry failure, missing entry, and missing, duplicate, malformed
or mismatched proof fail closed without returning an environment or replaying
the preparation; an entered outcome without proof, including cancellation or
timeout, fails with `EXECUTION_OUTCOME_UNKNOWN` and is reported as `reconciling`
for AMC to resolve. Inspect native execution and any side effects before retrying. Only typed nonacceptance before entry (a valid
`TOKEN:backpressure:MS` frame with exit 75) submits a new request with a fresh
token after the delay, still as waiting. There is no unaccounted fallback.
Cancellation waits for AMC's client to finish its cleanup attempt; the broker
retains reservations whose native cleanup remains unconfirmed. The final shared
export waiter also awaits its producer; cancelling one of several waiters leaves
the others running. The flake library and package advertise
`preparationAdmissionVersion = 2` and `preparationBackpressureVersion = 1`.

Use the shell tool's `workdir` field for another project. A `cd` inside the
command changes its eventual directory but does not select another environment:
preparation has already occurred at launch. The native shell description includes
this guidance. Approval and successful environment evaluation are separate gates;
auto approval cannot repair a failed Nix evaluation, download or build.

In manual mode (or after explicit denial), the form identifies the canonical `.envrc` and its revision. Review and grant
trust using native `direnv allow`, then choose **Approved in direnv — retry**.
The form does not grant trust itself: every retry checks direnv again. Editing
while a form is pending cancels the obsolete form and resolves the current
revision. Declining rejects the held operation and suppresses repeat prompts
for that session/revision; it never falls back to the old environment. Caller
cancellation removes its pending form. This implements an execution barrier,
not a watcher that pauses reasoning or interrupts active jobs.

**Upstream dependency:** proposal `e11f63b2f743dc37da7621408a5b5486e2a9b2b4`
in [draft upstream PR #50644](https://github.com/anomalyco/opencode/pull/50644),
based on upstream `b8aa08f260130452dc87fbc20c2a4e2ff743e642`. It exposes validated
session identity and cancellation in both Promise and Effect shell APIs. Native
tests cover direct-user-shell identity and interruption before spawn. It is a
contribution branch, **not an upstream merge or a production dependency**.

The hook signal covers preparation and is aborted on hook completion or caller
interruption; it is not a child-process lifetime signal. The updated native shell
tool authorizes the original command, shell and working directory **before** the
preparation hook. Hook changes to those fields require authorization again before
spawn. A denied original invocation executes no project preparation.

`environment: "project"` is the default shell-tool mode. Use
`environment: "bootstrap"` explicitly for repair. Configure `bootstrapEnvironment`
as an independent string-to-string host-tool environment (requiring `PATH` and
an absolute `HOME`); bootstrap never loads `.envrc` or session-selected environments and never
copies the project baseline. Missing configuration fails explicitly. Bootstrap
retains command permissions and bypasses the session preparation queue so repair
remains available while project preparation is waiting.

Recognized `LOCK_DRIFT` failures block repeated exports for the unchanged input
generation within this plugin instance. Content changes to `.envrc`, `flake.nix`,
or `flake.lock`, native watch changes, or `project-env-retry` release that block.
The block is bounded and resets on plugin reload; successful caching stays with
direnv. Progress receipts include native invocation, session, tool-call and shared
preparation identities without environment values. Catalog queries require the
existing lock with `--no-update-lock-file` alone: Nix's `--no-write-lock-file`
permits an in-memory relock even when both flags are supplied.

`consistencyLocks` maps canonical project roots to absolute persistent anchors.
Exports and catalog queries take shared locks; a cooperating declaration/lock
promotion takes the same anchor exclusively. For example, configure an anchor
at `/workspaces/example/.git/environment-preparation.lock`. The lock covers definition
visibility only; it does not replace evaluation or nix-direnv layout locks.

The old registered-tool wrapper's direct-shell bypass is closed in that modified
candidate: both paths now wait at the same hook, and native command denial still
prevents side effects. This is not evidence that unmodified upstream is ready.
PTYs and formatters still need equivalent context/coverage; this entrypoint is
not yet an all-commands production policy. Verify the native hook capability
against the exact backend selected by the consumer.

Run the model-free native-executor canary against an explicit candidate:

```sh
node test/check-project-environment-v2.mjs /absolute/opencode /absolute/direnv /absolute/nix /absolute/nix-direnv/direnvrc
```

For source testing, set `OPENCODE_SOURCE=/checkout` and pass the declared Bun
executable instead of `opencode`. The check uses isolated state and fixtures,
tests direct-shell approval plus native permission denial, and preserves its
redacted backend log. `PROJECT_ENV_PLUGIN` may select an exact packaged plugin
directory. When testing a consumer wrapper, `PROJECT_ENV_IMPLEMENTATION` supplies
its immutable Harbor implementation path as the `plugin` option. It does not
open production state or issue provider requests.

Run this separately from `npm test` when changing preparation or the native
adapter. It verifies shared-waiter and final-waiter cancellation, bounded hung
cache renewal, bootstrap access during preparation/lock waits, and lock/child cleanup
followed by successful retries. The cache fixture sources the supplied
nix-direnv script with controlled `_nix` responses: a dangling profile must renew
once for concurrent callers, and warm loads must preserve the watched cache.
This exercises real nix-direnv cache handling, not actual Nix builds or GC.

The Nix `environments` check supplies real direnv/Nix binaries. Local resolver
tests run with `DIRENV_BIN=/absolute/direnv NIX_BIN=/absolute/nix node --test
test/project-environment.test.mjs`. Fixture flakes are evaluated but not built;
they test catalog selection and `.envrc` behavior, not nix-direnv realization.

The experimental Pkl MCP plugin has been removed. This package owns project
environment preparation, not a separate language-server implementation.

### V1 environment adapter

After publishing and locking this flake, import
`inputs.harbor-llm.homeManagerModules.default`. Minimal V1 consumer:

```nix
{inputs, pkgs, compatibleOpencode, ...}: {
  imports = [inputs.harbor-llm.homeManagerModules.default];
  programs.opencode = {
    enable = true;
    package = compatibleOpencode;
  };
  programs.harborLlm = {
    enable = true;
    opencode.enable = true;
    opencode.apiVersion = "v1";
    projects.example = {
      root = "/workspaces/example";
      shells = {
        default = inputs.example.devShells.${pkgs.stdenv.hostPlatform.system}.default;
        docs = inputs.example.devShells.${pkgs.stdenv.hostPlatform.system}.docs;
      };
    };
  };
}
```

`compatibleOpencode` must implement the neutral version-1 replacement contract:
the `shell.env` input carries `harborLlm: 1`, and `harborLlmReplace: true` in
the output requests full environment replacement. Permission checks precede
preparation and replacement. The package exposes
`harborLlmEnvironmentVersion = 1` in its passthru, preserved by any wrapper.
The module rejects an unmarked V1 package, and the adapter independently
requires the runtime handshake before selection. A package marker alone is
not execution evidence. Runtime patches and architecture-specific process
policies belong to the consumer's integration layer.

V2 is the module's default API. Set `programs.harborLlm.opencode.options`
with explicit `roots`, `serverURL` and managed `opencode` executable (or supply
the native service credential at runtime). The module supplies immutable
direnv/Nix/setsid/flock paths. V1 uses `plugin`; V2 uses `plugins`; only one
entrypoint is rendered. The V2 runtime must expose the session-aware native
shell hook described above.

`preparationLockDirectory` optionally selects an absolute persistent lock
directory. Its default is `harbor-llm` under the private runtime directory,
or the user's cache fallback. Integrations migrating an existing installation
must configure the old directory until all old preparation processes have
drained. Keep the same anchor inodes throughout that transition.

Restart OpenCode once after installing the module. Run an ordinary Bash call to
verify the replacement hook (a direnv rejection can still establish the hook
handshake). Then use `harbor_devshell` with `list`, `select`, `status`, or `clear`.
Changing a selection needs no restart. Direct `nix develop -c`, `direnv exec`,
and other command-wrapper permissions remain unchanged.

Preparation uses a fixed `nix develop <approved-drv> --profile <private-runtime-profile> --command <store-node>
<store-capture>` operation, with a timeout, output bound, and process-group
cancellation. Hook output and captured values are never included in tool
responses. Realized store paths are reused by Nix; captured environments are
not reused across sessions. Private runtime profiles retain toolchain GC roots
for the harness process lifetime; normal exit removes them, while a crash may
leave them until reboot. These profiles contain Nix store references, not
captured credentials. No cache publication or credential refresh is
performed by this adapter. Operators may pre-realize approved shells through
their normal build and cache publication workflow.

Hooks that depend on an interactive TTY, leave background services running, or
export paths into Nix's disposable preparation directory are not supported.
Temporary-directory variables are reset after capture; arbitrary references
to transient files cannot be repaired automatically. Use persistent,
project-independent setup in language Harbor hooks, such as Harbor's Cargo cache.

### LSP bridge

A project's Harbor LSP map comes from OpenCode's `lsp` config. The bridge
merges server fields from `opencode.json`, `opencode.jsonc`,
`.opencode/opencode.json`, and `.opencode/opencode.jsonc`, in that order.
All four support JSONC comments and trailing commas. The project environment's
`OPENCODE_CONFIG_CONTENT` takes precedence over the files; the launching
shell's value is ignored. The resolver never approves an `.envrc`.

```sh
harbor-llm-lsp list [DIR]                  # {name: {command, extensions, env?, initialization?}}
harbor-llm-lsp omp [DIR]                   # OMP project LSP overrides as JSON
harbor-llm-lsp serve [--trusted-only] SELECTOR[,...] [DIR]
```

`serve` starts the first Harbor server matching a name or extension.
`--trusted-only` requires a project covered by `programs.harborLlm.lsp.roots`
and a successful capture from an approved `.envrc` inside the project root.
An approved ancestor `.envrc` outside a nested flake does not grant trust.

The module exposes read-only artifacts built on the configured CLI:

- `lsp.claudeCodePlugin`: a Claude Code plugin with one lazily started server
  per language family. Load it with `CLAUDE_CODE_PLUGIN_DIRS`.
- `lsp.ompProvider`: set `PI_LSP_CONFIG_COMMAND` to
  `lib.getExe config.programs.harborLlm.lsp.ompProvider`. This runs
  `harbor-llm-lsp omp [DIR]` with packaged server shims. OMP keeps its native
  defaults for servers Harbor doesn't override. Untrusted projects supply no
  server commands, but explicit disables still apply, including `"lsp": false`.
- `lsp.opencodePlugin`: an OpenCode v2 plugin (v2 has no LSP runtime) over the
  pinned, MIT-licensed `opencode-v2-lsp-support`; Harbor entries replace the
  committed file's per server. Add it to `plugins`.
- `lsp.vscodeExtension`: a VS Code extension that starts every server in each
  workspace folder's map, e.g. as a builtin extension of Antigravity IDE.
- `lsp.antigravityHooks`: an Antigravity agent `hooks.json`
  (`$GEMINI_HOME/config/hooks.json`). Its PreToolUse hook records the files
  edit calls name and checks them at the next other tool call: clean files
  pass silently, errors deny that one call with the report. Antigravity drops
  PostToolUse output, so a denial is the only way to reach the model.

## Checks

```sh
node --test test/*.test.mjs
treefmt --ci
```

Flake checks expose the stdlib tests, packaged plugin entrypoints, module
evaluation, formatting and the `harbor-meta` dev-shell check. Runtime patch
qualification belongs to the integration that owns the patch. Live OpenCode permission
denial, two-shell switching, and Rust compilation still require deploying the
patched runtime. Unit tests do not establish those live integration guarantees.
