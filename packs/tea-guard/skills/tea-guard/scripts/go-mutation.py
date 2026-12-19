"""Optional Go diff probes for trusted POSIX jobs. See references/go-mutation.md before running."""
import argparse
from contextlib import suppress
import hashlib
import json
import os
from pathlib import Path
import random
import re
import signal
import subprocess
import sys
import tempfile
import time

from tree_sitter import Language, Parser
import tree_sitter_go

TEST = ["go", "test", "-json", "-count=1", "-timeout=20s", "-mod=readonly", "./..."]
SWAP = {"<": "<=", "<=": "<", ">": ">=", ">=": ">", "==": "!=", "!=": "=="}
STATUSES = {"survived", "test_failure", "timeout", "compile", "drift", "invalid"}
SLOT = 45


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def git(*args, data=None):
    return subprocess.check_output(["git", *args], input=data, timeout=30)


def revision(ref):
    return git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}").decode().strip()


def check_tree(head):
    require(not git("rev-parse", "--show-prefix").strip(), "run at the repository root")
    require(not git("status", "--porcelain", "-uall").strip(), "dirty checkout")
    require(revision("HEAD") == head, "HEAD changed")


def snapshot(head):
    # Use committed bytes without worktree filters, untracked files or export attributes.
    entries = []
    for entry in git("ls-tree", "-rz", head).split(b"\0")[:-1]:
        meta, raw = entry.split(b"\t", 1)
        mode, _, oid = meta.split()
        path = Path(raw.decode())
        require(mode in (b"100644", b"100755", b"120000"), "unsupported Git entry")
        require(not path.is_absolute() and ".." not in path.parts, "invalid Git path")
        require(path.name != "go.mod" or path == Path("go.mod"), "nested module")
        entries.append((path, mode, oid))
    blobs = git("cat-file", "--batch", data=b"".join(x[2] + b"\n" for x in entries))
    files = {}
    pos = 0
    for path, mode, oid in entries:
        end = blobs.index(b"\n", pos)
        actual, kind, size = blobs[pos:end].split()
        require(actual == oid and kind == b"blob", "missing blob")
        pos = end + 1
        files[path] = (blobs[pos:pos + int(size)], None if mode == b"120000" else mode == b"100755")
        pos += int(size) + 1
    for path, (data, executable) in files.items():
        if executable is not None:
            continue
        target = Path(data.decode())
        dest = path.parent / target
        require(path.name != "go.mod" and not target.is_absolute() and ".." not in target.parts
                and dest in files and files[dest][1] is not None and not data.endswith(b"/"),
                f"unsupported link: {path}")
    require(Path("go.mod") in files, "missing root go.mod")
    return files


def changed_paths(base, head):
    parts = iter(git("diff", "--name-status", "-z", "-M", base, head).split(b"\0")[:-1])
    for status in parts:
        old = next(parts).decode()
        new = next(parts).decode() if status.startswith(b"R") else old
        yield Path(new), old


def changed_lines(base, head, path, old):
    diff = git("--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv",
               "--no-color", "-M", "-U0", base, head, "--", old, str(path))
    for start, count in re.findall(rb"(?m)^@@ -[0-9,]+ \+(\d+)(?:,(\d+))? @@", diff):
        yield range(int(start), int(start) + int(count or b"1"))


def edits(node):
    field = node.child_by_field_name
    if node.type == "binary_expression":
        op = field("operator")
        token = op.text.decode()
        if token in SWAP:
            yield op, SWAP[token], "equality" if token in ("==", "!=") else "boundary"
        elif token in ("&&", "||"):
            for part in ("left", "right"):
                expr = field(part)
                if expr.type in ("binary_expression", "call_expression", "unary_expression",
                                 "identifier", "selector_expression", "parenthesized_expression"):
                    yield expr, "true" if token == "&&" else "false", "logic"
    elif node.type in ("assignment_statement", "inc_statement", "dec_statement"):
        lhs = (field("left") or node).named_children
        if node.parent.type == "statement_list" and len(lhs) == 1:
            if lhs[0].type in ("selector_expression", "index_expression"):
                yield node, "{}", "write"


def walk(node, function=None):
    if node.type in ("method_declaration", "function_declaration"):
        function = node.child_by_field_name("name").text.decode()
    if function:
        for child, new, kind in edits(node):
            if len(child.text) <= 350 and child.text.decode() != new:
                yield dict(line=child.start_point.row + 1, start=child.start_byte,
                           end=child.end_byte, fn=function, kind=kind,
                           old=child.text.decode(), new=new)
    for child in node.named_children:
        yield from walk(child, function)


def select(files, base, head, limit):
    parser = Parser(Language(tree_sitter_go.language()))
    points = []
    for path, old in sorted(changed_paths(base, head)):
        if path not in files or files[path][1] is None or path.suffix != ".go" or path.name.endswith("_test.go"):
            continue
        if {"vendor", "examples", "testdata"}.intersection(path.parts):
            continue
        source = files[path][0]
        if re.search(rb"(?m)^// Code generated .* DO NOT EDIT\.\r?$", source):
            continue
        tree = parser.parse(source)
        require(not tree.root_node.has_error, f"cannot parse {path}")
        ranges = list(changed_lines(base, head, path, old))
        for point in walk(tree.root_node):
            if any(point["line"] in interval for interval in ranges):
                points.append(dict(file=str(path), **point))
    random.Random("diff-v1/" + head).shuffle(points)
    points.sort(key=lambda p: p["kind"] not in ("boundary", "logic"))
    return len(points), points[:limit]


def count_passes(events, names, passed):
    for event in events:
        if "Package" in event:
            passed.setdefault(event["Package"], 0)
    for package, _, action in names:
        passed[package] += int(action == "pass")


def classify(code, raw, passed=None):
    events = [json.loads(line) for line in raw.splitlines() if line.startswith(b"{")]
    names = sorted([e["Package"], e["Test"], e["Action"]] for e in events
                   if "Test" in e and e["Action"] in ("pass", "skip"))
    if passed is not None:
        count_passes(events, names, passed)
    if b"panic: test timed out" in raw:
        return "timeout", names
    if any(e["Action"] == "build-fail" or e.get("FailedBuild") for e in events):
        return "compile", names
    failed = {e["Package"] for e in events if e["Action"] == "fail" and "Test" in e}
    packages = {e["Package"] for e in events if e["Action"] == "fail" and "Test" not in e}
    if code == 1 and failed and failed == packages:
        return "test_failure", names
    if code == 0 and not failed and not packages and any(v[2] == "pass" for v in names):
        return "survived", names
    return "invalid", names


def go_env():
    env = dict(PATH=os.environ["PATH"], GOENV="off", GOWORK="off", GOTOOLCHAIN="local",
               GOPROXY="off", HOME=str(Path.home()))
    with tempfile.TemporaryDirectory() as tmp:
        cache = json.loads(subprocess.check_output(
            ["go", "env", "-json", "GOMODCACHE", "GOCACHE", "GOVERSION", "GOOS", "GOARCH"],
            cwd=tmp, env={**env, **{k: os.environ[k] for k in ("GOCACHE", "GOMODCACHE", "GOPATH")
                                   if k in os.environ}}, timeout=10))
    env.update({k: cache.pop(k) for k in ("GOCACHE", "GOMODCACHE")})
    return env, cache


def test_command(points, scope):
    if scope == "module" or not points:
        return TEST.copy()
    dirs = sorted({Path(p["file"]).parent.as_posix() for p in points})
    require(all("..." not in d and "@" not in d and "\\" not in d for d in dirs),
            "unsupported package path")
    return TEST[:-1] + ["." if d == "." else "./" + d for d in dirs]


def invoke(root, env, timeout, command=None, passed=None):
    with subprocess.Popen(command or TEST, cwd=root, env=env, stdout=subprocess.PIPE,
                          stderr=subprocess.STDOUT, start_new_session=True) as proc:
        try:
            raw = proc.communicate(timeout=timeout)[0]
        except subprocess.TimeoutExpired:
            return "timeout", []
        finally:
            with suppress(ProcessLookupError):
                os.killpg(proc.pid, signal.SIGKILL)
    return classify(proc.returncode, raw, passed)


def run_one(files, point, env, deadline, command):
    start = time.monotonic()
    with tempfile.TemporaryDirectory() as temp:
        root = Path(temp) / "src"
        for path, (source, executable) in files.items():
            dest = root / path
            dest.parent.mkdir(parents=True, exist_ok=True)
            if executable is None:
                dest.symlink_to(source.decode())
                continue
            if point and str(path) == point["file"]:
                a, b = point["start"], point["end"]
                require(source[a:b].decode() == point["old"], "source mismatch")
                source = source[:a] + point["new"].encode() + source[b:]
            dest.write_bytes(source)
            if executable:
                dest.chmod(0o700)
        remaining = deadline - time.monotonic()
        require(remaining > 0, "budget exhausted")
        passed = {}
        status, names = invoke(root, dict(env, HOME=temp, TMPDIR=temp, GIT_CEILING_DIRECTORIES=temp),
                               min(SLOT, remaining), command, passed)
    return dict(status=status, suite=sha(json.dumps(names).encode()), tests=len(names), passed_by_package=passed,
                ms=int((time.monotonic() - start) * 1000))


def execute(plan, files, env, deadline):
    if not plan["points"]:
        return dict(plan=plan, state="skipped", results=[])
    command = plan["command"]
    baseline = run_one(files, None, env, deadline - SLOT, command)
    report = dict(plan=plan, state="incomplete", baseline=baseline, results=[])
    if baseline["status"] != "survived":
        return report
    for i, point in enumerate(plan["points"]):
        if time.monotonic() >= deadline - SLOT:
            break
        row = run_one(files, point, env, deadline - SLOT, command)
        if row["status"] == "survived" and row["suite"] != baseline["suite"]:
            row["status"] = "drift"
        report["results"].append(dict(index=i, **row))
    end = report["restored"] = run_one(files, None, env, deadline, command)
    if (len(report["results"]) == len(plan["points"]) and end["status"] == "survived"
            and end["suite"] == baseline["suite"]):
        report["state"] = "complete"
    return report


def read_report(path, plan):
    require(Path.cwd() not in path.resolve().parents, "keep reports outside the checkout")
    raw = path.read_bytes()
    require(sha(raw) == os.getenv("TEA_MUTATION_SHA256"), "missing or mismatched trusted digest")
    report = json.loads(raw)
    require(report["plan"] == plan and report["state"] == "complete", "stale or incomplete")
    base = report["baseline"]
    end = report["restored"]
    require(base["status"] == end["status"] == "survived" and base["tests"] == end["tests"] > 0
            and base["suite"] == end["suite"], "invalid controls")
    require(len(report["results"]) == len(plan["points"]) > 0, "invalid result count")
    counts = base["passed_by_package"]
    require(counts == end["passed_by_package"] and any(counts.values()), "invalid package counts")
    empty = sorted(pkg for pkg, count in counts.items() if not count)
    note = f"; no direct passing tests in {', '.join(empty)}" if empty else ""
    diagnostics = []
    for i, (row, point) in enumerate(zip(report["results"], plan["points"])):
        require(row["index"] == i and row["status"] in STATUSES, "invalid result")
        if row["status"] == "survived":
            require(row["suite"] == base["suite"] and row["tests"] == base["tests"], "test drift")
            require(row["passed_by_package"] == counts, "package drift")
            diagnostics.append(dict(file=point["file"], line=point["line"], severity="warn",
                                    message=f"Survived {point['kind']} probe in {point['fn']} (#{i}){note}"))
    return diagnostics


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--base", required=True, help="trusted ancestor of HEAD")
    parser.add_argument("--limit", type=int, default=4)
    parser.add_argument("--scope", choices=("packages", "module"), default="packages")
    reader = parser.add_mutually_exclusive_group()
    reader.add_argument("--read", type=Path, help="validate an existing report only")
    reader.add_argument("--plugin", type=Path, help="display a report via JSON v1 only")
    args = parser.parse_args()
    try:
        require(0 < args.limit <= 100, "limit must be 1..100")
        require(args.plugin or not os.getenv("TEA_GUARD_MODE"), "use --plugin inside tea-guard")
        deadline = time.monotonic() + 300
        base, head = revision(args.base), revision("HEAD")
        check_tree(head)
        git("merge-base", "--is-ancestor", base, head)
        files = snapshot(head)
        count, points = select(files, base, head, args.limit)
        env, toolchain = go_env()
        plan = dict(version=2, runner=sha(Path(__file__).read_bytes()), scope=args.scope,
                    command=test_command(points, args.scope),
                    base=base, head=head, limit=args.limit, toolchain=toolchain,
                    candidates=count, points=points)
        if args.read or args.plugin:
            if args.plugin:
                require(os.getenv("TEA_GUARD_MODE") == "all", "use check --all")
            result = read_report(args.read or args.plugin, plan)
        else:
            result = execute(plan, files, env, deadline)
        check_tree(head)
        print(json.dumps(result))
        return 2 if isinstance(result, dict) and result["state"] == "incomplete" else 0
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as error:
        print("Mutation evidence unavailable:", error, file=sys.stderr)
        if args.plugin:
            print("[]")
            return 0
        return 2


if __name__ == "__main__":
    sys.exit(main())
