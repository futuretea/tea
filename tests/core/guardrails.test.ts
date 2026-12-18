import { describe, expect, it } from "vitest";
import {
  detectGitWriteSubcommand,
  evaluateToolCallGuardrail,
  isShellMutatingCommand,
  redactHighConfidenceSecrets,
  scanHighConfidenceSecrets,
} from "../../src/core/guardrails.js";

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
});
