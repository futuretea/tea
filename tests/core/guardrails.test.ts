import { describe, expect, it } from "vitest";
import {
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
  redactHighConfidenceSecrets,
  scanHighConfidenceSecrets,
} from "../../src/core/guardrails.js";
import {
  extractRedirectionTargets,
  findProtectedPathHitInCommand,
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

    // Shell direct writers, deleters, fd redirections, sed/perl variants, quoted inline scripts, and compound attacks blocked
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
      "perl -pie 's/a/b/' .state/v1/run-1/state.json",
      "cat tmp.json | tee .state/v1/run-1/state.json",
      "node -e \"require('fs').writeFileSync('.state/v1/run-1/state.json', '{}')\"",
      "python3 -c \"import pathlib; pathlib.Path('.state/v1/run-1/state.json').write_text('{}')\"",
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

    // Read-only guardrail / readonly-shell mutating command detection covers fd redirects, nested shells, inline evals, git mutators, and avoids false positives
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
      'node -e "require(\'fs\').writeFileSync(\'x\', \'y\')"',
      'python3 -c "open(\'x\', \'w\').write(\'y\')"',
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

    // cd/pushd/env -C, quoted paths with spaces, embedded-quote redirection, and directory-level deletion/rename
    for (const cmd of [
      "cd .tea && rm config.json",
      "cd .tea && echo {} > config.json",
      "cd secrets && rm api.key",
      "pushd .tea && rm config.json",
      "env -C .tea rm config.json",
      'rm "my dir/secret.txt"',
      'echo hi > ./".env"',
      "rm -rf .github/workflows",
      "mv secrets secrets.bak",
      'cd "$SUB" && rm .env',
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

    expect(detectGitWriteSubcommand("echo $'don\\'t' && git commit -m bypass").isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand("echo $'a\\'b' && rm -rf .env", protectedCfg.protectedPaths, "/repo")).not.toBeNull();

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

    // Subshell-local cd must apply inside the subshell without leaking to outer cwd
    expect(findProtectedPathHitInCommand("(cd sub && rm secret.txt)", secretRules, "/repo", 0, "/repo")).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("cd sub && (cd /tmp && ls) && rm secret.txt", secretRules, "/repo", 0, "/repo"),
    ).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("(cd /tmp && ls) && rm secret.txt", secretRules, "/repo/sub", 0, "/repo"),
    ).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("echo $(cd /tmp && ls) && rm secret.txt", secretRules, "/repo/sub", 0, "/repo"),
    ).not.toBeNull();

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

    // Wrapper chdir with preceding value flags / attached -C, and pushd/popd tracking
    expect(findProtectedPathHitInCommand("env -u FOO -C .tea touch config.json", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("env -C.tea touch config.json", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sudo -u root -D .tea touch config.json", secretRules, "/repo")).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("cd sub && pushd /tmp && popd && rm secret.txt", secretRules, "/repo", 0, "/repo"),
    ).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("pushd /tmp && popd && rm secret.txt", secretRules, "/repo/sub", 0, "/repo"),
    ).not.toBeNull();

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

    // Parent-shell redirections ignore wrapper chdir; non-wrapper args never trigger chdir; subprocess cd does not shift parent cwd
    expect(
      findProtectedPathHitInCommand("cd sub && env -C /tmp echo pwned > secret.txt", secretRules, "/repo", 0, "/repo"),
    ).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("sudo -D /tmp echo pwned > secret.txt", secretRules, "/repo/sub", 0, "/repo"),
    ).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("cd sub && rm -f env -C /tmp secret.txt", secretRules, "/repo", 0, "/repo"),
    ).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("echo env -C .tea > config.json", secretRules, "/repo", 0, "/repo"),
    ).toBeNull();
    expect(
      findProtectedPathHitInCommand("cd sub && env cd /tmp && rm secret.txt", secretRules, "/repo", 0, "/repo"),
    ).not.toBeNull();
  });

  it("keeps precompiled secret regexes re-entrant and preserves sticky redirection lexing and per-cwd matcher caching", () => {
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

    // Multi-segment cd chains reuse & invalidate per-cwd protected path matchers accurately
    const rules = [
      { glob: "sub/secret.txt", sourceLayer: "shared" as const },
      { glob: "root-only/secret.env", sourceLayer: "shared" as const },
    ];
    expect(
      findProtectedPathHitInCommand("echo 1 && echo 2 && cd sub && echo 3 && rm secret.txt", rules, "/repo", 0, "/repo"),
    ).toMatchObject({ glob: "sub/secret.txt" });
    expect(
      findProtectedPathHitInCommand("cd sub && cd ../root-only && rm secret.env", rules, "/repo", 0, "/repo"),
    ).toMatchObject({ glob: "root-only/secret.env" });
    expect(
      findProtectedPathHitInCommand("cd sub && rm secret.env", rules, "/repo", 0, "/repo"),
    ).toBeNull();
  });

  it("decodes ANSI-C quoting ($'...'), handles Bash 4.1+ named FD redirections, interpreter value flags, versioned python, sed writers, and mutating git subcommands", () => {
    const secretRules = [{ glob: ".env", sourceLayer: "shared" as const }];

    // P0-1: ANSI-C quoting in redirections and escape sequences (\xHH, \0nnn, \uHHHH)
    expect(findProtectedPathHitInCommand("echo x > $'.env'", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("echo x >> $'\\x2eenv'", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("rm $'\\x2eenv'", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("rm $'\\056env'", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("rm $'\\u002eenv'", secretRules, "/repo")).not.toBeNull();
    expect(detectGitWriteSubcommand("$'\\x67it' commit -m hi").isGitCommit).toBe(true);
    expect(detectGitWriteSubcommand("$'git' $'commit' -m hi").isGitCommit).toBe(true);
    expect(isShellMutatingCommand("$'\\x72m' foo.txt")).toBe(true);
    // Bidirectional positive: read-only ANSI-C commands remain allowed
    expect(isShellMutatingCommand("echo $'hello\\nworld'")).toBe(false);
    expect(findProtectedPathHitInCommand("cat $'.env'", secretRules, "/repo")).toBeNull();

    // P1-4: Bash 4.1+ named FD redirection prefix {fd}>/dev/null
    expect(detectGitWriteSubcommand("{fd}>/dev/null git commit -m hi").isGitCommit).toBe(true);
    expect(findProtectedPathHitInCommand("{fd}>/dev/null rm .env", secretRules, "/repo")).not.toBeNull();
    expect(isShellMutatingCommand("{fd}>/dev/null rm foo.txt")).toBe(true);
    // Bidirectional positive: named FD on read-only command stays read-only
    expect(isShellMutatingCommand("{fd}>/dev/null git status")).toBe(false);

    // P1-3: Interpreter value flags before -c/-e and versioned python3.X
    for (const cmd of [
      'python3 -W ignore -c "open(\'.env\',\'w\').write(\'x\')"',
      'python3.11 -c "open(\'.env\',\'w\').write(\'x\')"',
      'python3.12 -X utf8 -c "open(\'.env\',\'w\').write(\'x\')"',
      'node -r fs -e "fs.writeFileSync(\'.env\',\'x\')"',
      'node --require fs -e "fs.writeFileSync(\'.env\',\'x\')"',
      'ruby -r fileutils -e "File.write(\'.env\',\'x\')"',
      'perl -I lib -e "open F, \'>\', \'.env\'"',
    ]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
      expect(findProtectedPathHitInCommand(cmd, secretRules, "/repo"), `expected protected hit: ${cmd}`).not.toBeNull();
    }
    // Bidirectional positive: interpreter info/read commands stay non-mutating
    expect(isShellMutatingCommand("python3 --version")).toBe(false);
    expect(isShellMutatingCommand("node -v")).toBe(false);

    // P1-2: Mutating git subcommands and sed write/script forms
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
      "sed -n '1w pwned.txt' README.md",
      "sed -f /tmp/script.sed README.md",
      "sed '/foo/w .env' README.md",
      "sed '/foo/s/a/b/w .env' README.md",
      "sed '1{w .env}' README.md",
      "sed '1w.env' README.md",
      "sed -e'1w .env' README.md",
      "sed -e '1p' -ne '1w .env' README.md",
      'sed -e "1e rm .env" README.md',
      'sed "s/^/rm .env #/e" README.md',
      "sed '/foo/e' README.md",
      "sed 's/foo/[bar/w .env' README.md",
      "sed 's/foo/[bar/e' README.md",
      "sed 'y/a/[/; 1w .env' README.md",
      "sed '1W .env' README.md",
      "sed -l 80 '1w .env' README.md",
      "sed --line-length 80 '1w .env' README.md",
      "sed -l '1w .env' README.md",
      "sed -I '' 's/a/b/' .env",
      "sed -I.bak 's/a/b/' .env",
      "sed -nl 80 '1w .env' README.md",
      "sed -nl80 '1w .env' README.md",
      "sed -il80 '1p' .env",
      "sed 's[a[b[w .env' README.md",
      "sed ':a; 1w .env' README.md",
      "gawk --include=inplace '{print}' .env",
      "awk --include=inplace '{print}' .env",
    ]) {
      expect(isShellMutatingCommand(cmd), `expected mutating: ${cmd}`).toBe(true);
    }
    expect(findProtectedPathHitInCommand("gawk --include=inplace '{print}' .env", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed '/foo/w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed '1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -e'1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -e'1w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand('sed -e "1e rm .env" README.md', secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand('sed "s/^/rm .env #/e" README.md', secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 's/^/rm .env/e' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 's/foo/[bar/w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 'y/a/[/; 1w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed '1W .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -l 80 '1w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -I '' 's/a/b/' .env", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -nl 80 '1w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 's[a[b[w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed ':a; 1w .env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 's/a/echo ok/ew.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 's/a/echo ok/e; 1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed 's/a/b/e; s/c/d/w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -i '' '1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -I '' '1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -I .bak '1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -i .bak '1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed -i '1w.env' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("sed $'1e touch \\x2eenv' README.md", secretRules, "/repo")).not.toBeNull();
    expect(findProtectedPathHitInCommand("perl -e $'unlink q(\\x2eenv)'", secretRules, "/repo")).not.toBeNull();
    expect(
      findProtectedPathHitInCommand("sed 's/a/b/w /tmp/out\ns/c/d/w.env' README.md", secretRules, "/repo"),
    ).not.toBeNull();
    // Bidirectional positive: read-only git remote / sed print / awk print queries remain allowed
    for (const roCmd of [
      "git remote",
      "git remote -v",
      "git remote show origin",
      "git remote get-url origin",
      "sed -n '1,10p' README.md",
      "sed 's/foo/bar/g' README.md",
      "sed 's/foo/[bar]/g' README.md",
      "sed 's[a[b[g' README.md",
      "sed 'y/a/[/' README.md",
      "sed -l 80 '1,5p' README.md",
      "sed -nl 80 '1,5p' README.md",
      "sed -e'i\\nhello' README.md",
      "sed -e'I\\nhello' README.md",
      "sed ':loop; N; $!b loop; s/foo/bar/g' README.md",
      "sed -n '/error/p' README.md",
      "sed 's/echo/write/g' README.md",
      "sed -n '1,5{p;q}' README.md",
      "sed -e '1,5p' -ne '/echo/p' README.md",
      "sed 'y/ew/WE/' README.md",
      "gawk '{print $1}' README.md",
    ]) {
      expect(isShellMutatingCommand(roCmd), `expected readonly: ${roCmd}`).toBe(false);
    }
  });
});
