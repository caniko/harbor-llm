# Harbor LSP bridge artifacts: the configured `harbor-llm-lsp` CLI
# (src/lsp.mjs) and one adapter per harness that cannot read a project's Harbor
# LSP map itself. Each adapter starts servers through the CLI.
{
  pkgs,
  package,
  options,
}: let
  inherit (pkgs) lib;
  runtime = "${package}/lib/harbor-llm";

  cli =
    pkgs.runCommand "harbor-llm-lsp" {
      nativeBuildInputs = [pkgs.makeWrapper];
      meta.mainProgram = "harbor-llm-lsp";
    } ''
      makeWrapper ${lib.getExe pkgs.nodejs} $out/bin/harbor-llm-lsp \
        --add-flags ${runtime}/src/lsp.mjs \
        --set HARBOR_LLM_LSP_OPTIONS ${pkgs.writeText "harbor-llm-lsp-options.json" (builtins.toJSON options)}
    '';

  # Claude Code maps each file extension to one plugin server and an LSP
  # languageId, and starts a server on the first matching file. One entry per
  # family serves whichever Harbor server the project declares for it.
  # ponytail: static family table; add a family when Harbor serves a new language.
  families = {
    c = {
      c = [".c" ".h"];
      cpp = [".cc" ".cpp" ".cxx" ".hh" ".hpp" ".hxx"];
    };
    csharp.csharp = [".cs"];
    css = {
      css = [".css"];
      scss = [".scss"];
      less = [".less"];
    };
    dart.dart = [".dart"];
    elixir.elixir = [".ex" ".exs"];
    go.go = [".go"];
    haskell.haskell = [".hs"];
    html.html = [".html" ".htm"];
    java.java = [".java"];
    javascript = {
      typescript = [".ts" ".mts" ".cts"];
      typescriptreact = [".tsx"];
      javascript = [".js" ".mjs" ".cjs"];
      javascriptreact = [".jsx"];
    };
    json = {
      json = [".json"];
      jsonc = [".jsonc"];
    };
    kotlin.kotlin = [".kt" ".kts"];
    lua.lua = [".lua"];
    markdown.markdown = [".md"];
    nix.nix = [".nix"];
    ocaml.ocaml = [".ml" ".mli"];
    php.php = [".php"];
    pkl.pkl = [".pkl"];
    python.python = [".py" ".pyi"];
    ruby.ruby = [".rb"];
    rust.rust = [".rs"];
    scala.scala = [".scala"];
    shell.shellscript = [".sh" ".bash"];
    sql.sql = [".sql"];
    svelte.svelte = [".svelte"];
    swift.swift = [".swift"];
    terraform.terraform = [".tf"];
    tex.latex = [".tex"];
    toml.toml = [".toml"];
    vue.vue = [".vue"];
    yaml.yaml = [".yaml" ".yml"];
    zig.zig = [".zig"];
  };

  # Match src/lsp.mjs's OMP_BUILTIN_SELECTORS, including selector priority.
  # OMP sees the shim basename. Ignore OMP's args: Harbor supplies its own.
  ompBuiltinSelectors = {
    rust-analyzer = "rust,rust-analyzer";
    nixd = "nixd";
    basedpyright = "basedpyright";
    pyright = "pyright";
    ruff = "ruff";
    clangd = "clangd,c,cpp";
    zls = "zls,zig";
    gopls = "gopls,go";
    typescript-language-server = "typescript-language-server,typescript";
    svelte = "svelte";
    vue-language-server = "vue-language-server,vue";
    hls = "hls,haskell";
    ocamllsp = "ocamllsp,ocaml";
    elixirls = "elixirls,elixir";
    jdtls = "jdtls,java";
    kotlin-lsp = "kotlin-lsp,kotlin";
    metals = "metals,scala";
    solargraph = "solargraph,ruby";
    lua-language-server = "lua-language-server,lua";
    terraformls = "terraformls,terraform";
    dartls = "dartls,dart";
    texlab = "texlab,tex";
    sourcekit-lsp = "sourcekit-lsp,swift";
    intelephense = "intelephense,php";
    omnisharp = "omnisharp,csharp";
  };
  ompShims = pkgs.runCommand "harbor-llm-omp-shims" {} ''
    mkdir -p "$out/bin"
    ${lib.concatStringsSep "\n" (lib.mapAttrsToList (id: selectors: ''
        cat > "$out/bin/${id}" <<'EOF'
        #!${pkgs.runtimeShell}
        exec ${lib.getExe cli} serve --trusted-only ${selectors}
        EOF
        chmod +x "$out/bin/${id}"
      '')
      ompBuiltinSelectors)}
  '';
in rec {
  inherit cli;

  # Load with CLAUDE_CODE_PLUGIN_DIRS (environment or settings `env`).
  claudeCodePlugin = pkgs.writeTextFile {
    name = "harbor-llm-claude-lsp";
    destination = "/.claude-plugin/plugin.json";
    text = builtins.toJSON {
      name = "harbor-lsp";
      version = "0.1.0";
      description = "Language servers from each project's Harbor LSP map";
      lspServers =
        lib.mapAttrs' (family: languages: let
          extensions = lib.concatLists (lib.attrValues languages);
        in
          lib.nameValuePair "harbor-${family}" {
            command = lib.getExe cli;
            args = ["serve" (lib.concatStringsSep "," extensions)];
            extensionToLanguage = lib.concatMapAttrs (language: lib.flip lib.genAttrs (_: language)) languages;
          })
        families;
    };
  };

  # OMP invokes this command with the project directory.
  ompProvider =
    pkgs.runCommand "harbor-llm-omp-lsp" {
      meta.mainProgram = "harbor-llm-omp-lsp";
      nativeBuildInputs = [pkgs.makeWrapper];
    } ''
      makeWrapper ${lib.getExe cli} "$out/bin/harbor-llm-omp-lsp" \
        --add-flags omp \
        --set HARBOR_LLM_LSP_CLI ${lib.getExe cli} \
        --set HARBOR_LLM_OMP_SHIMS ${ompShims}/bin
    '';

  # OpenCode v2 plugin directory: plugins/opencode-lsp over the pinned
  # opencode-v2-lsp-support (MIT). Upstream is copied, not linked, so its
  # imports resolve harbor-llm's node_modules (smol-toml) beside it. The patch
  # stops servers idle for `idleTimeoutMs` (default 10 min): one serve process
  # otherwise keeps a rust-analyzer for every Cargo workspace it ever touched.
  # The second reports a file whose servers could not start as unchecked,
  # instead of as clean.
  opencodePlugin = pkgs.runCommand "harbor-llm-opencode-lsp" {} ''
    mkdir -p $out
    cp -r ${pkgs.fetchFromGitHub {
      owner = "christensenjairus";
      repo = "opencode-v2-lsp-support";
      rev = "e055c985c4aeef9a557093832bf2c36fbe99a549";
      hash = "sha256-6jjXI1j1idbQuj6j8NWzsW4/JPBPoUYltHXd16dP7Xw=";
    }} $out/upstream
    chmod -R u+w $out/upstream
    patch -d $out/upstream -p1 < ${./opencode-lsp-idle.patch}
    patch -d $out/upstream -p1 < ${./opencode-lsp-unavailable.patch}
    substitute ${runtime}/plugins/opencode-lsp/server.js $out/server.js --replace-fail @cli@ ${lib.getExe cli}
    cp ${runtime}/plugins/opencode-lsp/antigravity-hook.mjs $out/
    ln -s ${runtime}/node_modules $out/node_modules
  '';

  # Antigravity `hooks.json` (`$GEMINI_HOME/config/hooks.json`): a PreToolUse
  # hook over the same vendored client that reports LSP errors in edited files.
  antigravityHooks = pkgs.writeText "harbor-llm-antigravity-hooks.json" (builtins.toJSON {
    harbor-lsp.PreToolUse = [
      {
        matcher = "*";
        hooks = [
          {
            type = "command";
            command = "${lib.getExe pkgs.nodejs} ${opencodePlugin}/antigravity-hook.mjs";
            timeout = 90;
          }
        ];
      }
    ];
  });

  # VS Code extension directory (publisher.name layout), e.g. for a builtin
  # `resources/app/extensions` entry of a VS Code fork such as Antigravity.
  vscodeExtension = pkgs.runCommand "harbor-lsp-vscode" {} ''
    mkdir -p $out
    cp ${runtime}/editors/vscode/package.json $out/
    substitute ${runtime}/editors/vscode/extension.js $out/extension.js --replace-fail @cli@ ${lib.getExe cli}
    ln -s ${runtime}/node_modules $out/node_modules
  '';
}
