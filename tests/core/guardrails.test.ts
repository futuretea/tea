import { describe, expect, it } from "vitest";
import {
  DEFAULT_BASH_TIMEOUT_MS,
  MAX_BASH_TIMEOUT_MS,
  applyDefaultBashTimeout,
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
  redactHighConfidenceSecrets,
  scanHighConfidenceSecrets,
} from "../../src/core/guardrails.js";
import {
  extractRedirectionTargets,
  findProtectedPathHitInCommand,
  splitShellSegments,
  tokenizeSegment,
} from "../../src/core/protected-paths.js";

const DEFAULT_CFG = { readonly: false, gitWriteAuth: true, secretDrop: true };

describe("runtime guardrails engine", () => {
  it("blocks write, edit, and mutating shell commands in read-only guardrail mode while allowing read-only shell", () => {
    const readonlyState = { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false };

    const editDecision = evaluateToolCallGuardrail(
      { toolName: "edit", input: { path: "a.ts", oldText: "1", newText: "2" } },
      DEFAULT_CFG,
      readonlyState,
    );
    expect(editDecision.action).toBe("block");
    if (editDecision.action === "block") {
      expect(editDecision.ruleId).toBe("guard-readonly");
    }

    const writeDecision = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: "a.ts", content: "hello" } },
      DEFAULT_CFG,
      readonlyState,
    );
    expect(writeDecision.action).toBe("block");

    const redirDecision = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "echo x > a.txt" } },
      DEFAULT_CFG,
      readonlyState,
    );
    expect(redirDecision.action).toBe("block");

    const readonlyDecision = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "git status && ls -la" } },
      DEFAULT_CFG,
      readonlyState,
    );
    expect(readonlyDecision.action).toBe("allow");
    expect(isShellMutatingCommand("git status --short")).toBe(false);
    expect(isShellMutatingCommand("sed -i 's/a/b/' file.txt")).toBe(true);
  });

  it("blocks unauthorized git write commands including global git flags and compound chains", () => {
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };

    for (const cmd of [
      'git commit -m "wip"',
      'git -C /tmp/repo -c user.name=bot commit -m "test"',
      "git --git-dir=.git --work-tree=. push origin main",
      "echo ok && git tag v1.0.0",
      'echo "$(git commit -m nested)"',
      "git reset --hard HEAD~1",
      "git rebase main",
    ]) {
      const detected = detectGitWriteSubcommand(cmd);
      expect(detected.isGitWrite).toBe(true);
      const res = evaluateToolCallGuardrail({ toolName: "bash", input: { command: cmd } }, DEFAULT_CFG, normalState);
      expect(res.action).toBe("block");
    }

    // Compound command combining another git write and git commit MUST still report isGitCommit=true
    const compoundCommit = detectGitWriteSubcommand('git merge --no-commit feature && git commit -m "merged"');
    expect(compoundCommit.isGitWrite).toBe(true);
    expect(compoundCommit.isGitCommit).toBe(true);

    expect(detectGitWriteSubcommand("git log -n 5 --oneline").isGitWrite).toBe(false);

    const allowed = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: 'git commit -m "ok"' } },
      DEFAULT_CFG,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: true },
    );
    expect(allowed.action).toBe("allow");
    if (allowed.action === "allow") {
      expect(allowed.gitCommitMatched).toBe(true);
      expect(allowed.gitWriteMatched).toBe(true);
    }
  });

  it("blocks high-confidence secrets in write/edit and never echoes plaintext secret in block reason (I5)", () => {
    const syntheticPem = ["-----BEGIN ", "EC PRIVATE KEY-----\nMIIEpAIBAAKCAQEA1234567890\n-----END ", "EC PRIVATE KEY-----"].join("");
    const syntheticAws = ["AKIA", "9988776655443322"].join("");
    const syntheticGh = ["ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789"].join("");

    expect(scanHighConfidenceSecrets(syntheticPem)).toContain("secret/pem-private-key");
    expect(scanHighConfidenceSecrets(syntheticAws)).toContain("secret/aws-access-key");
    expect(scanHighConfidenceSecrets(syntheticGh)).toContain("secret/github-token");

    for (const payload of [syntheticPem, syntheticAws, syntheticGh]) {
      const res = evaluateToolCallGuardrail(
        { toolName: "write", input: { path: "creds.txt", content: `value=${payload}\n` } },
        DEFAULT_CFG,
        { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
      );
      expect(res.action).toBe("block");
      if (res.action === "block") {
        expect(res.reason).not.toContain(payload);
        expect(res.reason).not.toContain("MIIEpAIBAAKCAQEA");
        expect(res.reason).not.toContain("9988776655443322");
        expect(res.reason).not.toContain("AbCdEfGhIjKlMnOpQrSt");
      }
    }

    // Real Pi 1.9.0 EditToolInput shape: { path, edits: [{ oldText, newText }] }
    const multiEditRes = evaluateToolCallGuardrail(
      {
        toolName: "edit",
        input: {
          path: "app.ts",
          edits: [
            { oldText: "const a = 1;", newText: "const a = 2;" },
            { oldText: "const k = '';", newText: `const k = "${syntheticAws}";` },
          ],
        },
      },
      DEFAULT_CFG,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(multiEditRes.action).toBe("block");
    if (multiEditRes.action === "block") {
      expect(multiEditRes.ruleId).toBe("guard-secret-drop");
      expect(multiEditRes.reason).not.toContain(syntheticAws);
    }

    // Stringified JSON edits and legacy flat newText remain defended too
    const stringifiedEditRes = evaluateToolCallGuardrail(
      {
        toolName: "edit",
        input: {
          path: "app.ts",
          edits: JSON.stringify([{ oldText: "t", newText: `token=${syntheticGh}` }]),
        },
      },
      DEFAULT_CFG,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(stringifiedEditRes.action).toBe("block");
    if (stringifiedEditRes.action === "block") {
      expect(stringifiedEditRes.reason).not.toContain(syntheticGh);
    }

    const legacyFlatEditRes = evaluateToolCallGuardrail(
      { toolName: "edit", input: { path: "app.ts", oldText: "const k = '';", newText: `const k = "${syntheticAws}";` } },
      DEFAULT_CFG,
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(legacyFlatEditRes.action).toBe("block");
    if (legacyFlatEditRes.action === "block") {
      expect(legacyFlatEditRes.reason).not.toContain(syntheticAws);
    }
  });

  it("blocks direct write/edit and shell writers/deleters on protectedPaths while allowing reads and controller CLI invocations", () => {
    const cfg = {
      ...DEFAULT_CFG,
      protectedPaths: [
        {
          glob: "**/.state/v1/**/state.json",
          reason: "Use the state controller CLI instead of editing state.json directly.",
          sourceLayer: "shared" as const,
        },
        {
          glob: ".github/workflows/**",
          reason: "Workflow changes require manual review.",
          sourceLayer: "project" as const,
        },
      ],
    };
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };

    // Direct write & edit blocked (both relative and absolute paths)
    const writeBlocked = evaluateToolCallGuardrail(
      { toolName: "write", cwd: "/repo", input: { path: ".state/v1/run-1/state.json", content: "{}" } },
      cfg,
      normalState,
    );
    expect(writeBlocked.action).toBe("block");
    if (writeBlocked.action === "block") {
      expect(writeBlocked.ruleId).toBe("guard-protected-paths");
      expect(writeBlocked.reason).toContain("state controller CLI");
    }

    const editAbsBlocked = evaluateToolCallGuardrail(
      {
        toolName: "edit",
        cwd: "/repo",
        input: { path: "/repo/.github/workflows/ci.yml", edits: [{ oldText: "a", newText: "b" }] },
      },
      cfg,
      normalState,
    );
    expect(editAbsBlocked.action).toBe("block");

    // Shell direct writers, deleters, fd redirections, sed in-place variants, and compound attacks blocked
    for (const cmd of [
      "echo '{}' > .state/v1/run-1/state.json",
      "echo '{}'>.state/v1/run-1/state.json",
      "echo '{}' 1> .state/v1/run-1/state.json",
      "cmd 2> .state/v1/run-1/state.json",
      "echo '{}' &> .state/v1/run-1/state.json",
      "rm -f .state/v1/run-1/state.json",
      'echo "$(rm .state/v1/run-1/state.json)"',
      "git rm .github/workflows/ci.yml",
      "git -C /repo mv .state/v1/run-1/state.json /tmp/x",
      'bash -c "rm -f .state/v1/run-1/state.json"',
      "sh -c 'rm .state/v1/run-1/state.json'",
      "sed -i 's/a/b/' .state/v1/run-1/state.json",
      "sed 's/a/b/' -i .state/v1/run-1/state.json",
      "sed --in-place 's/a/b/' .state/v1/run-1/state.json",
      "sed -Ei 's/a/b/' .state/v1/run-1/state.json",
      "cat tmp.json | tee .state/v1/run-1/state.json",
      "node scripts/controller.js complete --run .state/v1/run-1/state.json && rm .state/v1/run-1/state.json",
    ]) {
      const res = evaluateToolCallGuardrail({ toolName: "bash", cwd: "/repo", input: { command: cmd } }, cfg, normalState);
      expect(res.action).toBe("block");
      if (res.action === "block") {
        expect(res.ruleId).toBe("guard-protected-paths");
      }
    }

    // Legitimate reads (even with writer-like path segments/fd redirects) & controller CLI scripts with -c/-e args MUST pass
    for (const safeCmd of [
      "cat .state/v1/run-1/state.json",
      "cat .state/v1/run-1/state.json 2>&1",
      'bash -c "cat .state/v1/run-1/state.json"',
      "cat .github/workflows/install.yml",
      "grep status .state/v1/tee-run/state.json",
      "node scripts/controller.js complete -c prod.json --run .state/v1/run-1/state.json --revision 5",
      "python3 scripts/controller.py run -e prod .state/v1/run-1/state.json",
      "jq .status .state/v1/run-1/state.json",
      "__proto__ .state/v1/run-1/state.json",
      "constructor .state/v1/run-1/state.json",
      "toString .state/v1/run-1/state.json",
    ]) {
      const res = evaluateToolCallGuardrail({ toolName: "bash", cwd: "/repo", input: { command: safeCmd } }, cfg, normalState);
      expect(res.action).toBe("allow");
    }

    // Read-only guardrail / readonly-shell mutating command detection covers fd redirects, nested shells, git mutators, and avoids false positives
    for (const mutating of [
      "echo hi>out.txt",
      "echo hi >/dev/null.txt",
      "cmd 2>err.log",
      "cmd &>all.log",
      "sed --in-place 's/a/b/' src/a.ts",
      "dd if=/dev/zero of=out.bin",
      'bash -c "rm -f src/a.ts"',
      "sh -ce 'echo x > out.txt'",
      'bash -o errexit -c "rm -f src/a.ts"',
      'bash -c \'bash -c "bash -c \\"bash -c \\\\\\"bash -c echo\\\\\\"\\""\'',
      "find . -name '*.tmp' -delete",
      "git restore src/a.ts",
      "git stash",
      "git branch -D old-branch",
      'git -c "user.name=a b" add .',
      "git config user.name foo",
    ]) {
      expect(isShellMutatingCommand(mutating)).toBe(true);
    }
    for (const readonlyCmd of [
      "git diff HEAD~1",
      "git diff install.sh",
      "cat install.sh",
      "git log -p install.sh",
      'git log --format="%h -> %s" -n 5',
      'grep "=>" src/core/guardrails.ts',
      'grep "0>1" src/core/guardrails.ts',
      'rg "rm" src/',
      "git status --short",
      "git stash list",
      "git branch -a",
      "git config --list",
      "pnpm test",
      "echo ok 2>&1",
      "echo ok >/dev/null",
      "echo ok >> /dev/null",
      "echo ok >| /dev/null",
      'bash -c "git status"',
      "[[ a > b ]]",
    ]) {
      expect(isShellMutatingCommand(readonlyCmd)).toBe(false);
    }
  });

  it("unwraps wrappers and nested shells for git write detection and fails closed on excessive nesting depth", () => {
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };

    for (const cmd of [
      'bash -c "git commit -m bypass"',
      "sh -c 'git push origin main'",
      'sudo git commit -m "privileged"',
      'sudo -u root git commit -m "flag-val-bypass"',
      'nice -n 10 git commit -m "nice-bypass"',
      'env -u HOME git commit -m "env-bypass"',
      'exec -a fake git commit -m "exec-bypass"',
      'timeout 30 git commit -m "timeout-bypass"',
      '2>/dev/null git commit -m "leading-redir-bypass"',
      '>| /dev/null git commit -m "noclobber-leading-redir"',
      'env -S "git commit -m split-string"',
      "bash -c -- 'git commit -m dashdash'",
      "bash -c -e 'git commit -m flag-after-c'",
      "bash --rcfile /dev/null -c 'git commit -m rcfile'",
      'nohup git commit -m "bg"',
      'exec git push origin main',
      'bash -c \'sh -c "sudo git commit -m deep"\'',
      'echo ok & git commit -m "background"',
      'echo "$(echo ")")" && git commit -m "quoted-paren"',
    ]) {
      const detected = detectGitWriteSubcommand(cmd);
      expect(detected.isGitWrite, cmd).toBe(true);
      const res = evaluateToolCallGuardrail({ toolName: "bash", input: { command: cmd } }, DEFAULT_CFG, normalState);
      expect(res.action, cmd).toBe("block");
    }

    // Double-bracket & single-bracket redirection bypass regression tests
    const protectedCfgForRedir = {
      ...DEFAULT_CFG,
      protectedPaths: [{ glob: "**/.state/**", sourceLayer: "shared" as const }],
    };
    for (const redirBypass of [
      "echo [[ pwned > .state/secret",
      "echo a#b > .state/secret",
      "echo ${#PATH} > .state/secret",
      "[[ 1 ]] > .state/secret # ]]",
      "[ 1 ] > .state/secret # ]",
      "[ a > .state/secret ]",
      "sudo -u root rm .state/secret",
      "2>/dev/null rm .state/secret",
      ">| /dev/null rm .state/secret",
    ]) {
      expect(isShellMutatingCommand(redirBypass), redirBypass).toBe(true);
      const prot = evaluateToolCallGuardrail(
        { toolName: "bash", cwd: "/repo", input: { command: redirBypass } },
        protectedCfgForRedir,
        normalState,
      );
      expect(prot.action, redirBypass).toBe("block");
      if (prot.action === "block") expect(prot.ruleId).toBe("guard-protected-paths");
    }

    expect(detectGitWriteSubcommand('bash -c "git commit -m x"').isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand('sudo git commit -m x').isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand('bash -c "git status"').isGitWrite).toBe(false);

    // Depth > 3 fails closed for both detectGitWriteSubcommand and protectedPaths
    const deepNested = 'bash -c \'bash -c "bash -c \\"bash -c \\\\\\"bash -c echo\\\\\\"\\""\'';
    const deepGit = detectGitWriteSubcommand(deepNested);
    expect(deepGit.isGitWrite).toBe(true);
    expect(deepGit.isGitCommit).toBe(true);

    const protectedCfg = {
      ...DEFAULT_CFG,
      protectedPaths: [{ glob: "**/.state/**", sourceLayer: "shared" as const }],
    };
    const deepProtected = evaluateToolCallGuardrail(
      { toolName: "bash", cwd: "/repo", input: { command: deepNested } },
      protectedCfg,
      normalState,
    );
    expect(deepProtected.action).toBe("block");
    if (deepProtected.action === "block") {
      expect(deepProtected.ruleId).toBe("guard-protected-paths");
    }
  });

  it("blocks secrets in mutating bash commands, redacts secrets safely, and blocks non-readonly MCP tools in readonly mode", () => {
    const syntheticAws = ["AKIA", "1122334455667788"].join("");
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };

    const bashSecretWrite = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: `echo "AWS_KEY=${syntheticAws}" > .env` } },
      DEFAULT_CFG,
      normalState,
    );
    expect(bashSecretWrite.action).toBe("block");
    if (bashSecretWrite.action === "block") {
      expect(bashSecretWrite.ruleId).toBe("guard-secret-drop");
      expect(bashSecretWrite.reason).not.toContain(syntheticAws);
    }

    // Nested bash -c secret write must also be blocked without echoing plaintext
    const nestedSecretWrite = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: `bash -c 'echo "${syntheticAws}" > .env'` } },
      DEFAULT_CFG,
      normalState,
    );
    expect(nestedSecretWrite.action).toBe("block");
    if (nestedSecretWrite.action === "block") {
      expect(nestedSecretWrite.ruleId).toBe("guard-secret-drop");
      expect(nestedSecretWrite.reason).not.toContain(syntheticAws);
    }

    // Read-only echo without redirection or writer bin is not false-positived as file write
    const bashReadOnly = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: `git grep "AKIA"` } },
      DEFAULT_CFG,
      normalState,
    );
    expect(bashReadOnly.action).toBe("allow");

    // Redaction helper replaces secrets with placeholders
    const redacted = redactHighConfidenceSecrets(`token=${syntheticAws}`);
    expect(redacted.matchedRuleIds).toContain("secret/aws-access-key");
    expect(redacted.text).toBe("token=[REDACTED:secret/aws-access-key]");

    // Non-readonly annotated MCP tool blocked in /readonly mode
    const mcpWriteBlocked = evaluateToolCallGuardrail(
      { toolName: "mcp__github__create_issue", input: { title: "hi" }, toolAnnotations: { readOnlyHint: false } },
      DEFAULT_CFG,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
    );
    expect(mcpWriteBlocked.action).toBe("block");
    if (mcpWriteBlocked.action === "block") {
      expect(mcpWriteBlocked.ruleId).toBe("guard-readonly");
    }
    const mcpReadAllowed = evaluateToolCallGuardrail(
      { toolName: "mcp__github__list_issues", input: {}, toolAnnotations: { readOnlyHint: true } },
      DEFAULT_CFG,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
    );
    expect(mcpReadAllowed.action).toBe("allow");
  });

  it("unwraps compound control-flow keywords, env flags before -S, process substitutions, embedded quotes, and nested backticks", () => {
    const protectedCfg = {
      ...DEFAULT_CFG,
      protectedPaths: [
        { glob: "**/.env", sourceLayer: "shared" as const },
        { glob: ".tea/**", sourceLayer: "shared" as const },
        { glob: ".github/workflows/**", sourceLayer: "shared" as const },
        { glob: "secrets/**", sourceLayer: "shared" as const },
        { glob: "my dir/secret.txt", sourceLayer: "shared" as const },
      ],
    };
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };
    const readonlyState = { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false };

    // Compound keywords (if/then/elif/else/do/while/until/coproc)
    for (const cmd of [
      "if true; then rm .env; fi",
      "if [ -f .env ]; then rm -f .env; fi",
      "for f in a; do rm .env; done",
      "while false; do echo hi > .env; done",
      "if false; then echo ok; else rm .env; fi",
    ]) {
      expect(isShellMutatingCommand(cmd)).toBe(true);
      expect(evaluateToolCallGuardrail({ toolName: "bash", cwd: "/repo", input: { command: cmd } }, protectedCfg, normalState).action).toBe("block");
      expect(evaluateToolCallGuardrail({ toolName: "bash", cwd: "/repo", input: { command: cmd } }, DEFAULT_CFG, readonlyState).action).toBe("block");
    }

    // Compound keyword wrapping git commit & workflow state
    expect(detectGitWriteSubcommand("if true; then git commit -m bypass; fi").isGitCommit).toBe(true);
    expect(
      evaluateToolCallGuardrail(
        { toolName: "bash", cwd: "/repo", input: { command: "if true; then rm .tea-workflow/runs/r1/run.json; fi" } },
        DEFAULT_CFG,
        normalState,
      ).action,
    ).toBe("block");

    // env with preceding or attached -S flags
    for (const cmd of [
      'env -i -S "git commit -m bypass"',
      'env -u FOO -S "git commit -m bypass"',
      'env -S"git commit -m bypass"',
    ]) {
      expect(detectGitWriteSubcommand(cmd).isGitCommit).toBe(true);
      expect(isShellMutatingCommand(cmd)).toBe(true);
    }
    expect(
      evaluateToolCallGuardrail({ toolName: "bash", cwd: "/repo", input: { command: 'env -u FOO -S "rm .env"' } }, protectedCfg, normalState).action,
    ).toBe("block");

    // Process substitutions <(...) and >(...)
    expect(detectGitWriteSubcommand('cat <(git commit -m "hi")').isGitCommit).toBe(true);
    expect(evaluateToolCallGuardrail({ toolName: "bash", cwd: "/repo", input: { command: "cat >(rm .env)" } }, protectedCfg, normalState).action).toBe("block");
    expect(isShellMutatingCommand("diff <(cat a.txt) <(cat b.txt)")).toBe(false);

    // Embedded quotes, backslash escapes, empty-quote prefixes, nested backticks
    for (const cmd of [
      'GIT_COMMITTER_NAME="Jane Doe" git commit -m "fix"',
      'git -c user.name="Jane Doe" commit -m "fix"',
      '\\git commit -m x',
      "g'i't commit -m x",
      '""git commit -m x',
      'echo `echo \\`git commit -m x\\``',
    ]) {
      expect(detectGitWriteSubcommand(cmd).isGitCommit).toBe(true);
      expect(isShellMutatingCommand(cmd)).toBe(true);
    }

    // Quoted paths with spaces, embedded-quote redirection, and directory-level deletion/rename
    for (const cmd of [
      'rm "my dir/secret.txt"',
      'echo hi > ./".env"',
      "rm -rf .github/workflows",
      "mv secrets secrets.bak",
    ]) {
      const hit = findProtectedPathHitInCommand(cmd, protectedCfg.protectedPaths, "/repo");
      expect(hit, `expected protected hit for: ${cmd}`).not.toBeNull();
    }
  });

  it("handles xargs, find -exec, git pull/branch mutations, and avoids false positives on read-only git tag, [[ a > b ]], and $((2 > 1))", () => {
    const protectedCfg = {
      ...DEFAULT_CFG,
      protectedPaths: [{ glob: "**/.env", sourceLayer: "shared" as const }],
    };
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };

    // xargs & find -exec mutators blocked; read-only targets remain allowed
    expect(isShellMutatingCommand("xargs rm .env")).toBe(true);
    expect(isShellMutatingCommand("echo .env | xargs rm")).toBe(true);
    expect(isShellMutatingCommand("find . -name .env -exec rm {} +")).toBe(true);
    expect(findProtectedPathHitInCommand("xargs rm .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("find . -name .env -exec rm {} +", protectedCfg.protectedPaths, "/repo")).not.toBeNull();
    expect(detectGitWriteSubcommand("xargs git commit -m x").isGitCommit).toBe(true);
    expect(isShellMutatingCommand("echo foo | xargs cat")).toBe(false);
    expect(isShellMutatingCommand("find . -name '*.ts' -exec cat {} +")).toBe(false);

    // git pull and positional git branch creation are mutating; read-only git branch queries stay allowed
    expect(isShellMutatingCommand("git pull")).toBe(true);
    expect(isShellMutatingCommand("git branch new-branch")).toBe(true);
    expect(isShellMutatingCommand("git branch")).toBe(false);
    expect(isShellMutatingCommand("git branch -a")).toBe(false);
    expect(isShellMutatingCommand("git branch --show-current")).toBe(false);

    // Read-only git tag queries do not false-positive; mutating tag commands remain blocked
    for (const roTag of ["git tag", "git tag -l", "git tag --list", "git tag -v v1.0.0", "git tag -n 5"]) {
      expect(isShellMutatingCommand(roTag), `expected readonly: ${roTag}`).toBe(false);
      expect(detectGitWriteSubcommand(roTag).isGitWrite, `expected non-write: ${roTag}`).toBe(false);
    }
    for (const rwTag of ["git tag v1.0.0", 'git tag -a v1.0.0 -m "release"', "git tag -d v1.0.0"]) {
      expect(isShellMutatingCommand(rwTag), `expected mutating: ${rwTag}`).toBe(true);
      expect(detectGitWriteSubcommand(rwTag).isGitWrite, `expected git-write: ${rwTag}`).toBe(true);
      expect(evaluateToolCallGuardrail({ toolName: "bash", input: { command: rwTag } }, DEFAULT_CFG, normalState).action).toBe("block");
    }

    // if [[ a > b ]] and arithmetic $((2 > 1)) do not false-positive as file redirections
    expect(isShellMutatingCommand("if [[ a > b ]]; then echo ok; fi")).toBe(false);
    expect(isShellMutatingCommand("echo $((2 > 1))")).toBe(false);

    // Comment lines with unmatched quotes, ANSI-C $'...' quoting, eval/builtin, and env -S trailing args
    expect(isShellMutatingCommand("# note; rm -rf /tmp/x")).toBe(false);
    expect(detectGitWriteSubcommand("# don't forget\ngit commit -m bypass").isGitCommit).toBe(true);
    expect(isShellMutatingCommand("# don't forget\ngit commit -m bypass")).toBe(true);
    expect(findProtectedPathHitInCommand("# don't touch\nrm -rf .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("echo ok # don't\necho pwned > .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("echo a#b > .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("echo ${#PATH} > .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();

    expect(detectGitWriteSubcommand('eval "git commit -m bypass"').isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand('eval "rm -f .env"', protectedCfg.protectedPaths, "/repo")).not.toBeNull();
    expect(detectGitWriteSubcommand('builtin eval "git commit -m bypass"').isGitCommit).toBe(true);
    expect(isShellMutatingCommand('eval "git status"')).toBe(false);

    expect(detectGitWriteSubcommand("env -S git commit -m bypass").isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand("env -S rm .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();
  });

  it("handles POSIX subshell groups, subshell cd scoping, PowerShell multi-arg -Command, and read-only command -v/-V", () => {
    const secretRules = [
      { glob: "sub/secret.txt", sourceLayer: "shared" as const },
      { glob: ".env", sourceLayer: "shared" as const },
    ];

    // POSIX subshell ( ... ) closing paren must never glue onto tokens
    for (const cmd of [
      "(cd sub && git push)",
      "(cd sub && git commit)",
      '(cd sub && bash -c "git commit")',
      '(cd sub && sh -c "git push")',
      "(cd sub && git reset --hard)",
      "(git commit)",
      "(git push)",
      "(git rebase)",
      "(git merge)",
      "true && (git push)",
      "false || (git commit)",
      "if (git push); then echo ok; fi",
    ]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
      expect(detectGitWriteSubcommand(cmd).isGitWrite, `expected git-write: ${cmd}`).toBe(true);
    }
    expect(detectGitWriteSubcommand("(cd sub && git commit)").isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand('(cd sub && bash -c "git commit")').isGitCommit).toBe(true);
    for (const cmd of ["(cd sub && npm install)", "(cd sub && find . -delete)", "(rm)"]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
    }
    expect(isShellMutatingCommand("(cd sub && git status)")).toBe(false);

    // PowerShell -c / -Command joins remaining multi-token arguments
    for (const cmd of [
      "pwsh -c git commit -m hi",
      "pwsh -NoProfile -Command git commit -m hi",
      "pwsh -ExecutionPolicy Bypass -Command git commit -m hi",
      "pwsh -Command git push origin main",
      "pwsh -c -- git commit -m hi",
    ]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
      expect(detectGitWriteSubcommand(cmd).isGitWrite, `expected git-write: ${cmd}`).toBe(true);
    }
    expect(detectGitWriteSubcommand("pwsh -c git commit -m hi").isGitCommit).toBe(true);
    for (const cmd of ["pwsh -c rm .env", "pwsh -Command Set-Content .env secret", "powershell -NoProfile -c rm .env"]) {
      expect(findProtectedPathHitInCommand(cmd, secretRules, "/repo", 0, "/repo"), `expected protected hit: ${cmd}`).not.toBeNull();
    }
    expect(isShellMutatingCommand("pwsh -NoProfile -Command git status")).toBe(false);

    // Read-only POSIX command -v / -V probes stay allowed; executing command forms remain blocked
    for (const roCmd of ["command -v rm", "command -V rm", "command -pv rm", "command -v touch", "command -v install"]) {
      expect(isShellMutatingCommand(roCmd), `expected readonly: ${roCmd}`).toBe(false);
    }
    expect(isShellMutatingCommand("command rm foo")).toBe(true);
    expect(isShellMutatingCommand("command -p rm foo")).toBe(true);
    expect(detectGitWriteSubcommand("command -p git commit -m hi").isGitCommit).toBe(true);
  });

  it("handles nested arithmetic parens, glued redirections, multi-arg pwsh scripts, heredoc quotes, chdir/popd, and wrapper edge cases", () => {
    const secretRules = [
      { glob: "sub/secret.txt", sourceLayer: "shared" as const },
      { glob: ".tea/config.json", sourceLayer: "shared" as const },
      { glob: "**/.env", sourceLayer: "shared" as const },
      { glob: "1.env", sourceLayer: "shared" as const },
      { glob: "-.env", sourceLayer: "shared" as const },
    ];

    // Nested grouping parens / quoted '((' inside $(( ... ))
    for (const cmd of [
      "echo $(( ((1) + 2) )) && git commit -m bypass",
      'echo $(( $(echo "((") + 1 )) && git commit -m bypass',
    ]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
      expect(detectGitWriteSubcommand(cmd).isGitCommit, `expected git-commit: ${cmd}`).toBe(true);
    }
    expect(findProtectedPathHitInCommand("echo $(( ((1) + 2) )) && rm .env", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("echo $(( ((1) + 2) )) > .env", secretRules, "/repo")).not.toBeNull();

    // Unquoted glued redirections (< / >) must still split command and subcommand words
    expect(isShellMutatingCommand("rm</dev/null .env")).toBe(true);
    expect(findProtectedPathHitInCommand("rm</dev/null .env", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("rm>/dev/null .env", secretRules, "/repo")).not.toBeNull();
    expect(detectGitWriteSubcommand("git</dev/null commit -m bypass").isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand("git commit>/dev/null -m bypass").isGitCommit).toBe(true);

    // Multi-argument PowerShell -c with script string + extra token
    expect(detectGitWriteSubcommand('pwsh -c "git commit -m hi" ";"').isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand('pwsh -c "rm .env" ";"', secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand('pwsh -c "echo x > .env" "#"', secretRules, "/repo")).not.toBeNull();

    // Heredoc bodies with unmatched quotes must not swallow subsequent commands
    expect(
      detectGitWriteSubcommand("cat <<'EOF' > notes.md\ndon't forget\nEOF\ngit commit -m \"add notes\"").isGitCommit,
    ).toBe(true);
    expect(
      findProtectedPathHitInCommand("cat <<'EOF' > notes.md\ndon't forget\nEOF\nrm .env", secretRules, "/repo"),
    ).not.toBeNull();
    expect(detectGitWriteSubcommand("cat <<EOF\ndon't\nEOF\ngit commit -m bypass").isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand("cat <<EOF\n$(git commit -m bypass)\nEOF").isGitCommit).toBe(true);

    // bash -O, env -S inner flags, time (...), double-quoted backtick \", and >& file targets starting with digit/dash
    expect(detectGitWriteSubcommand('bash -O extglob -c "git commit -m bypass"').isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand('bash -O extglob -c "rm .env"', secretRules, "/repo")).not.toBeNull();
    expect(detectGitWriteSubcommand('env -S "-u FOO git commit -m bypass"').isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand('env -S "-u FOO rm .env"', secretRules, "/repo")).not.toBeNull();
    expect(isShellMutatingCommand('env -S "-u FOO git status"')).toBe(false);
    expect(detectGitWriteSubcommand("time (git commit)").isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand("time (cd sub && git commit)").isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand('echo "`bash -c \\"git commit -m bypass\\"`"').isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand("echo hi >& 1.env", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("echo hi >& -.env", secretRules, "/repo")).not.toBeNull();
    expect(isShellMutatingCommand("if true; then [[ a > b ]]; fi")).toBe(false);
  });

  it("keeps precompiled secret regexes re-entrant and preserves sticky redirection lexing", () => {
    const aws1 = ["AKIA", "1111222233334444"].join("");
    const aws2 = ["ASIA", "5555666677778888"].join("");
    const ghp = ["ghp_", "AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPp1234"].join("");
    const payload = `a=${aws1} b=${aws2} c=${ghp}`;

    // Repeated calls must never leak RegExp.lastIndex across invocations or multiple matches
    for (let i = 0; i < 3; i += 1) {
      const res = redactHighConfidenceSecrets(payload);
      expect(res.matchedRuleIds).toEqual(["secret/aws-access-key", "secret/github-token"]);
      expect(res.text).toBe("a=[REDACTED:secret/aws-access-key] b=[REDACTED:secret/aws-access-key] c=[REDACTED:secret/github-token]");
      expect(redactHighConfidenceSecrets("clean text without secrets")).toEqual({
        text: "clean text without secrets",
        matchedRuleIds: [],
      });
    }

    // Fast-path redirection target scan & sticky-regex tokenization preserve numeric words and process substitution
    expect(extractRedirectionTargets("echo 123abc foo bar")).toEqual([]);
    expect(tokenizeSegment("echo 123abc 2>/dev/null >>out.log <<<word")).toEqual(["echo", "123abc"]);
    expect(tokenizeSegment("diff <(cat a) >(cat b)")).toEqual(["diff", "<(cat", "a)", ">(cat", "b)"]);

    // Deeply nested subshells terminate cleanly at flatten depth cap without dropping content
    const deepSub = `${"(".repeat(20)}git commit -m hi${")".repeat(20)}`;
    expect(splitShellSegments(deepSub).length).toBeGreaterThan(0);
  });

  it("enforces cooperative seatbelt: allows interpreters and /tmp redirections while blocking explicit writers, git mutators, and protected roots", () => {
    const secretRules = [{ glob: ".env", sourceLayer: "shared" as const }];

    // Mutating git subcommands and explicit sed in-place forms remain blocked
    for (const cmd of [
      "git clone https://example.com/repo.git",
      "git init",
      "git worktree add ../wt main",
      "git update-ref HEAD HEAD~1",
      "git gc",
      "git prune",
      "git notes add -m hi",
      "git submodule update --init",
      "git remote add origin https://example.com/a.git",
      "git remote set-url origin https://example.com/b.git",
      "sed -I '' 's/a/b/' .env",
      "sed -I.bak 's/a/b/' .env",
      "sed -il80 '1p' .env",
      "sed -ie 's/a/b/' .env",
    ]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
    }
    expect(findProtectedPathHitInCommand("sed -I '' 's/a/b/' .env", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -i .bak 's/a/b/' .env", secretRules, "/repo")).not.toBeNull();

    // Cooperative seatbelt: interpreters, read-only sed/awk, and find -exec ... > /tmp/... are allowed in /readonly
    const readonlyState = { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false, teaHome: "/tmp/tea-home" };
    for (const allowedCmd of [
      'node -e "console.log(1)"',
      'python3 -c "print(1)"',
      'perl -e "print 1"',
      'ruby -e "puts 1"',
      "gawk '{print $1}' README.md",
      "pytest > /tmp/tea-ro-check.log",
      "find . -exec sh -c 'echo \"$1\" > /tmp/out.txt' _ {} \\;",
      "git remote",
      "git remote -v",
      "git remote show origin",
      "git remote get-url origin",
      "sed -n '1,10p' README.md",
      "sed 's/foo/bar/g' README.md",
      "sed -e'i\\nhello' README.md",
      "sed -e'I\\nhello' README.md",
      "sed -finit.sed README.md",
      "sed -ne '-i' README.md",
      "sed -nf init.sed README.md",
      "sed ':loop; N; $!b loop; s/foo/bar/g' README.md",
    ]) {
      const dec = evaluateToolCallGuardrail(
        { toolName: "bash", cwd: "/repo", input: { command: allowedCmd } },
        DEFAULT_CFG,
        readonlyState,
      );
      expect(dec.action, `expected allow in readonly: ${allowedCmd}`).toBe("allow");
    }

    // /tmp redirections targeting cwd, policyBaseCwd, or teaHome are still blocked in /readonly
    for (const blockedTmp of [
      { cwd: "/tmp/my-repo", policyBaseCwd: undefined, cmd: "echo x > /tmp/my-repo/a.txt" },
      { cwd: "/repo", policyBaseCwd: "/tmp/base-repo", cmd: "echo x > /tmp/base-repo/a.txt" },
      { cwd: "/repo", policyBaseCwd: undefined, cmd: "echo x > /tmp/tea-home/settings.json" },
    ]) {
      const dec = evaluateToolCallGuardrail(
        { toolName: "bash", cwd: blockedTmp.cwd, policyBaseCwd: blockedTmp.policyBaseCwd, input: { command: blockedTmp.cmd } },
        DEFAULT_CFG,
        readonlyState,
      );
      expect(dec.action, `expected block for: ${blockedTmp.cmd}`).toBe("block");
    }
  });

  it("derives accurate readonlySource block reasons without misleading /readonly off hints (S4)", () => {
    const configOnly = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "rm foo.txt" } },
      { ...DEFAULT_CFG, readonly: true },
      { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false },
    );
    expect(configOnly.action).toBe("block");
    if (configOnly.action === "block") {
      expect(configOnly.reason).toContain("guardrails.readonly");
      expect(configOnly.reason).not.toContain("/readonly off");
    }

    // Even when session readonlyModeEnabled is also true, config.readonly: true must still report config source
    const configPlusSession = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: "a.txt", content: "x" } },
      { ...DEFAULT_CFG, readonly: true },
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
    );
    expect(configPlusSession.action).toBe("block");
    if (configPlusSession.action === "block") {
      expect(configPlusSession.reason).toContain("guardrails.readonly");
      expect(configPlusSession.reason).not.toContain("/readonly off");
    }

    const subagentBlock = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "rm foo.txt" } },
      DEFAULT_CFG,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false, readonlySource: "subagent" },
    );
    expect(subagentBlock.action).toBe("block");
    if (subagentBlock.action === "block") {
      expect(subagentBlock.reason).toContain("read-only subagent");
      expect(subagentBlock.reason).not.toContain("/readonly off");
    }

    const btwBlock = evaluateToolCallGuardrail(
      { toolName: "write", input: { path: "a.txt", content: "x" } },
      DEFAULT_CFG,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false, readonlySource: "btw-readonly" },
    );
    expect(btwBlock.action).toBe("block");
    if (btwBlock.action === "block") {
      expect(btwBlock.reason).toContain("/btw");
      expect(btwBlock.reason).not.toContain("/readonly off");
    }

    const sessionBlock = evaluateToolCallGuardrail(
      { toolName: "bash", input: { command: "rm foo.txt" } },
      DEFAULT_CFG,
      { readonlyModeEnabled: true, gitWriteAuthorizedOnce: false },
    );
    expect(sessionBlock.action).toBe("block");
    if (sessionBlock.action === "block") {
      expect(sessionBlock.reason).toContain("/readonly off");
    }
  });

  it("injects default 120s and max 600s bash/powershell timeouts with strict env parsing and SDK ceiling clamping (S3)", () => {
    expect(DEFAULT_BASH_TIMEOUT_MS).toBe(120_000);
    expect(MAX_BASH_TIMEOUT_MS).toBe(600_000);

    const omitted: Record<string, unknown> = { command: "sleep 1" };
    applyDefaultBashTimeout("bash", omitted, {});
    expect(omitted.timeout).toBe(120);

    const validExplicit: Record<string, unknown> = { command: "sleep 1", timeout: 300 };
    applyDefaultBashTimeout("powershell", validExplicit, {});
    expect(validExplicit.timeout).toBe(300);

    const capped: Record<string, unknown> = { command: "sleep 1", timeout: 900 };
    applyDefaultBashTimeout("bash", capped, {});
    expect(capped.timeout).toBe(600);

    // Custom env values
    const customDefault: Record<string, unknown> = { command: "sleep 1" };
    applyDefaultBashTimeout("bash", customDefault, { BASH_DEFAULT_TIMEOUT_MS: "180000", BASH_MAX_TIMEOUT_MS: "900000" });
    expect(customDefault.timeout).toBe(180);

    const customMax: Record<string, unknown> = { command: "sleep 1", timeout: 1000 };
    applyDefaultBashTimeout("bash", customMax, { BASH_DEFAULT_TIMEOUT_MS: "180000", BASH_MAX_TIMEOUT_MS: "900000" });
    expect(customMax.timeout).toBe(900);

    // default > max raises max = default
    const raisedMax: Record<string, unknown> = { command: "sleep 1", timeout: 500 };
    applyDefaultBashTimeout("bash", raisedMax, { BASH_DEFAULT_TIMEOUT_MS: "700000", BASH_MAX_TIMEOUT_MS: "300000" });
    expect(raisedMax.timeout).toBe(500);
    const raisedDefault: Record<string, unknown> = { command: "sleep 1" };
    applyDefaultBashTimeout("bash", raisedDefault, { BASH_DEFAULT_TIMEOUT_MS: "700000", BASH_MAX_TIMEOUT_MS: "300000" });
    expect(raisedDefault.timeout).toBe(700);

    // Invalid / dirty / huge env strings fallback or clamp to Pi SDK 32-bit timer ceiling (2_147_483s)
    for (const dirty of ["120abc", "NaN", "-1", "0", "Infinity", ""]) {
      const inp: Record<string, unknown> = { command: "echo hi" };
      applyDefaultBashTimeout("bash", inp, { BASH_DEFAULT_TIMEOUT_MS: dirty, BASH_MAX_TIMEOUT_MS: dirty });
      expect(inp.timeout, `dirty=${dirty}`).toBe(120);
    }
    const hugeEnv: Record<string, unknown> = { command: "echo hi" };
    applyDefaultBashTimeout("bash", hugeEnv, { BASH_DEFAULT_TIMEOUT_MS: "9e15", BASH_MAX_TIMEOUT_MS: "9e15" });
    expect(hugeEnv.timeout).toBe(2_147_483);

    // Non-positive / non-finite explicit input timeouts are left untouched for SDK validation
    for (const bad of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) {
      const inp: Record<string, unknown> = { command: "echo hi", timeout: bad };
      applyDefaultBashTimeout("bash", inp, {});
      expect(Object.is(inp.timeout, bad)).toBe(true);
    }

    // Non-shell tools are untouched
    const readInput: Record<string, unknown> = { path: "README.md" };
    applyDefaultBashTimeout("read", readInput, {});
    expect(readInput.timeout).toBeUndefined();
  });

  it("unwraps bundled short option clusters with value arguments across POSIX shells and command wrappers without read-only false positives", () => {
    const normalState = { readonlyModeEnabled: false, gitWriteAuthorizedOnce: false };
    const protectedCfg = {
      ...DEFAULT_CFG,
      protectedPaths: [{ glob: "**/.state/**", sourceLayer: "shared" as const }],
    };

    for (const gitCommitCmd of [
      'bash -euo pipefail -c "git commit -m bundled-euo"',
      'bash -eo pipefail -c "git commit -m bundled-eo"',
      'bash -co pipefail "git commit -m bundled-co"',
      'bash -oo errexit pipefail -c "git commit -m bundled-oo"',
      'sudo -Eu root git commit -m "sudo-bundled"',
      'env -iC /tmp git commit -m "env-bundled"',
      'env -iC /tmp -S "git commit -m env-split-bundled"',
    ]) {
      const git = detectGitWriteSubcommand(gitCommitCmd);
      expect(git.isGitWrite, gitCommitCmd).toBe(true);
      expect(git.isGitCommit, gitCommitCmd).toBe(true);
      expect(isShellMutatingCommand(gitCommitCmd), gitCommitCmd).toBe(true);
      const decision = evaluateToolCallGuardrail(
        { toolName: "bash", cwd: "/repo", input: { command: gitCommitCmd } },
        DEFAULT_CFG,
        normalState,
      );
      expect(decision.action, gitCommitCmd).toBe("block");
    }

    for (const mutatingProtectedCmd of [
      'bash -euo pipefail -c "rm -f .state/secret"',
      'bash -co pipefail "rm -f .state/secret"',
      'find . -print0 | xargs -0I {} rm {} .state/secret',
      'find . -print0 | xargs -0n 1 rm .state/secret',
      'sudo -Eu root rm .state/secret',
      'env -iC /tmp rm .state/secret',
    ]) {
      expect(isShellMutatingCommand(mutatingProtectedCmd), mutatingProtectedCmd).toBe(true);
      const hit = findProtectedPathHitInCommand(mutatingProtectedCmd, protectedCfg.protectedPaths, "/repo");
      expect(hit, mutatingProtectedCmd).not.toBeNull();
      const decision = evaluateToolCallGuardrail(
        { toolName: "bash", cwd: "/repo", input: { command: mutatingProtectedCmd } },
        protectedCfg,
        normalState,
      );
      expect(decision.action, mutatingProtectedCmd).toBe("block");
    }

    // Read-only equivalents with bundled short flags must remain non-mutating and allowed
    for (const safeCmd of [
      'bash -euo pipefail -c "ls -la"',
      'bash -co pipefail "git status"',
      'bash -oo errexit pipefail -c "git diff HEAD~1"',
      'find . -print0 | xargs -0n 1 ls',
      'find . -print0 | xargs -0I {} echo {}',
      'sudo -Eu root git status',
      'env -iC /tmp git diff',
    ]) {
      expect(isShellMutatingCommand(safeCmd), safeCmd).toBe(false);
      expect(detectGitWriteSubcommand(safeCmd).isGitWrite, safeCmd).toBe(false);
    }
  });

  it("handles POSIX backslash-newline line continuations (LF and CRLF) across tokenizer, redirections, wrappers, and guardrails", () => {
    const envRule = [{ glob: ".env", sourceLayer: "local" as const }];

    for (const gitCmd of [
      'git \\\n  commit -m "hello"',
      'git \\\r\n  commit -m "hello-crlf"',
      'git \\\ncommit -m "no-indent"',
      'bash \\\n  -c "git commit -m hi"',
      'env FOO=1 \\\n  git commit -m "env-cont"',
    ]) {
      const git = detectGitWriteSubcommand(gitCmd);
      expect(git.isGitWrite, gitCmd).toBe(true);
      expect(git.isGitCommit, gitCmd).toBe(true);
      expect(isShellMutatingCommand(gitCmd), gitCmd).toBe(true);
    }

    for (const writeCmd of [
      "env FOO=1 \\\n  rm -rf .env",
      "sudo \\\n  rm -rf .env",
      "\\\nrm -rf .env",
      "echo hi > \\\n  .env",
      "echo hi > \\\r\n  .env",
      "echo hi > .e\\\nnv",
    ]) {
      expect(isShellMutatingCommand(writeCmd), writeCmd).toBe(true);
      expect(findProtectedPathHitInCommand(writeCmd, envRule, "/repo")?.glob, writeCmd).toBe(".env");
    }

    expect(extractRedirectionTargets("echo hi > \\\n  .env")).toEqual([".env"]);
    expect(extractRedirectionTargets("echo hi > \\\r\n  .env")).toEqual([".env"]);
    expect(tokenizeSegment("git \\\n  commit -m 'a\\\nb'")).toEqual(["git", "commit", "-m", "a\\\nb"]);
    expect(tokenizeSegment('echo "a\\\nb"')).toEqual(["echo", "ab"]);

    // Escaped backslash before newline (\\\\\n) splits segments rather than acting as line continuation
    const escapedBackslashCmd = "echo ok \\\\\nrm -rf .env";
    expect(splitShellSegments(escapedBackslashCmd)).toEqual(["echo ok \\\\", "rm -rf .env"]);
    expect(isShellMutatingCommand(escapedBackslashCmd)).toBe(true);
    expect(findProtectedPathHitInCommand(escapedBackslashCmd, envRule, "/repo")?.glob).toBe(".env");

    // Read-only multi-line commands with continuations remain non-mutating
    expect(isShellMutatingCommand("git \\\n  diff HEAD~1")).toBe(false);
    expect(detectGitWriteSubcommand("git \\\n  status --short").isGitWrite).toBe(false);
  });
});
