'use strict';
// Standalone, opt-in Vitest runner for trusted isolated POSIX jobs.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync, spawn } = require('node:child_process');
const { parseArgs, isDeepStrictEqual } = require('node:util');
const { createHash } = require('node:crypto');
const ts = require('typescript');

const sha = data => createHash('sha256').update(data).digest('hex');
const check = (ok, reason) => { if (!ok) throw Error(reason); };
const git = (...args) => execFileSync('git', args, { maxBuffer: 128 << 20, timeout: 30000 });
const revision = ref => git('rev-parse', '--verify', '--end-of-options', ref + '^{commit}').toString().trim();
const command = ['node_modules/vitest/vitest.mjs', 'run', '--reporter=json', '--outputFile=<temp>/result.json', '--no-cache'];

function clean(head) {
  check(!git('rev-parse', '--show-prefix').toString().trim() && !git('status', '--porcelain', '-uall').length
    && revision('HEAD') === head, 'need a clean, stable repository root');
}

function snapshot(head) {
  const files = new Map();
  for (const entry of git('ls-tree', '-rz', head).toString().split('\0').slice(0, -1)) {
    const [meta, file] = [entry.slice(0, entry.indexOf('\t')), entry.slice(entry.indexOf('\t') + 1)];
    const [mode, type, oid] = meta.split(' ');
    check(type === 'blob' && ['100644', '100755'].includes(mode), 'links and submodules unsupported');
    check(!path.isAbsolute(file) && !file.includes('\ufffd') &&
      !file.split('/').some(s => ['..', 'node_modules', '.git'].includes(s)), 'unsupported path');
    files.set(file, { oid, mode: parseInt(mode.slice(-3), 8) });
  }
  check(files.has('package.json'), 'missing root package.json');
  const raw = execFileSync('git', ['cat-file', '--batch'], {
    input: Array.from(files.values(), f => f.oid + '\n').join(''), maxBuffer: 128 << 20, timeout: 30000
  });
  let pos = 0;
  for (const f of files.values()) {
    const end = raw.indexOf(10, pos);
    const [oid, kind, size] = raw.toString('ascii', pos, end).split(' ');
    check(oid === f.oid && kind === 'blob', 'invalid snapshot');
    f.bytes = raw.subarray(end + 1, end + 1 + Number(size));
    pos = end + 2 + Number(size);
  }
  return files;
}

const swaps = new Map([['<','<='],['<=','<'],['>','>='],['>=','>'],['===','!=='],['!==','==='],
  ['==','!='],['!=','=='],['&&','||'],['||','&&']]);

function candidates(file, source, ranges) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  check(!tree.parseDiagnostics.length, 'cannot parse ' + file);
  const points = [];
  function visit(node) {
    if (ts.isTypeNode(node)) return;
    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken;
      const old = op.getText(tree);
      const start = op.getStart(tree);
      const line = tree.getLineAndCharacterOfPosition(start).line + 1;
      if (swaps.has(old) && ranges.some(([lo, count]) => lo <= line && line < lo + count)) {
        const kind = /^[<>]/.test(old) ? 'boundary' : /^[&|]/.test(old) ? 'logic' : 'equality';
        points.push({ file, line, start, old, replacement: swaps.get(old), kind });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return points;
}

function select(files, base, head, limit) {
  const all = [];
  const names = git('diff', '-M', '--name-status', '-z', base, head).toString().split('\0');
  for (let i = 0; i < names.length - 1;) {
    const status = names[i++];
    const old = names[i++];
    const file = status.startsWith('R') ? names[i++] : old;
    if (!files.has(file) || !/\.(?:tsx?|[mc]ts)$/i.test(file) ||
        /(?:^|\/)(?:__tests__|tests?|fixtures?|examples?|dist|vendor|coverage|generated|__mocks__)(?:\/|$)|\.(?:d|spec|test|generated)\.[^.]+$/i.test(file)) continue;
    const bytes = files.get(file).bytes;
    const source = bytes.toString();
    check(Buffer.from(source).equals(bytes), 'expected UTF-8');
    if (/^\s*(?:\/\/|\/\*|\*)\s*(?:@generated|code generated|auto-generated)/im.test(source)) continue;
    const diff = git('--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv', '--no-color',
      '-M', '-U0', base, head, '--', old, file).toString();
    const ranges = Array.from(diff.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm),
      m => [Number(m[1]), Number(m[2] ?? 1)]);
    all.push(...candidates(file, source, ranges));
  }
  const rank = p => Number(p.kind === 'equality') + sha(JSON.stringify([head, p.file, p.start]));
  all.sort((a,b) => rank(a).localeCompare(rank(b), 'en'));
  return { candidates: all.length, points: all.slice(0, limit) };
}

function classify(report, code, root) {
  const names = [], failures = [];
  let passed = 0, failed = 0, broken = false, timeout = false;
  for (const suite of report.testResults) {
    const tests = suite.assertionResults;
    if (suite.status === 'failed' && !tests.some(t => t.status === 'failed')) broken = true;
    for (const t of tests) {
      const active = ['passed', 'failed'].includes(t.status);
      names.push(JSON.stringify([path.relative(root, suite.name), t.ancestorTitles, t.title, active ? 'active' : t.status]));
      if (t.status === 'passed') passed++;
      if (t.status === 'failed') {
        failed++;
        failures.push([path.relative(root, suite.name), t.fullName]);
        if (/timed out|timeout of/i.test(t.failureMessages.join(' '))) timeout = true;
      }
    }
  }
  const status = resultStatus(report, code, names.length, passed, failed, timeout, broken);
  return { status, tests: names.length, passed, failed, failures, suite: sha(JSON.stringify(names.sort())) };
}

function resultStatus(report, code, count, passed, failed, timeout, broken) {
  if (timeout) return 'timeout';
  if (broken || count !== report.numTotalTests || passed !== report.numPassedTests ||
      failed !== report.numFailedTests) return 'invalid';
  if (code === 0 && report.success && passed && !failed && !report.numFailedTestSuites) return 'survived';
  if (code === 1 && !report.success && failed) return 'test_failure';
  return 'invalid';
}

function invoke(root, temp, timeout, argv = command.map(arg =>
  arg.replace('<temp>', () => temp))) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, argv, { cwd: root, detached: true, stdio: 'ignore',
      env: { PATH: path.dirname(process.execPath) + ':/usr/bin:/bin', HOME: temp, TMPDIR: temp,
        CI: 'true', GIT_CEILING_DIRECTORIES: temp, npm_config_offline: 'true' } });
    let expired = false;
    const stop = () => {
      try { process.kill(-child.pid, 'SIGKILL'); }
      catch (err) { if (err.code !== 'ESRCH') reject(err); }
    };
    const timer = setTimeout(() => { expired = true; stop(); }, timeout);
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', code => { clearTimeout(timer); stop(); resolve(expired ? 'timeout' : code); });
  });
}

function validateDependencies(root, dir = root) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) validateDependencies(root, path.join(dir, entry.name));
    if (!entry.isSymbolicLink()) continue;
    const link = path.join(dir, entry.name);
    const dest = fs.readlinkSync(link);
    const within = file => !path.relative(root, file).split(path.sep).includes('..');
    check(!path.isAbsolute(dest) && within(path.resolve(dir, dest)) &&
      within(fs.realpathSync(link)), 'unsupported dependency link: ' + path.relative(root, link));
  }
}

async function run(files, point, deadline, build) {
  const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ts-probe-')));
  try {
    const root = path.join(temp, 'src');
    for (const [file, { bytes, mode }] of files) {
      const dest = path.join(root, file);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      let data = bytes;
      if (point?.file === file) {
        const { start, old, replacement } = point;
        const source = bytes.toString();
        check(source.startsWith(old, start), 'source mismatch');
        data = source.slice(0, start) + replacement + source.slice(start + old.length);
      }
      fs.writeFileSync(dest, data, { mode });
    }
    fs.cpSync('node_modules', path.join(root, 'node_modules'), {
      recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
      filter: src => !['.vite', '.vite-temp', '.cache'].includes(path.basename(src))
    });
    if (build) {
      const budget = Math.min(45000, deadline - Date.now());
      if (budget <= 0) return { status:'timeout' };
      const result = await invoke(root, temp, budget, build);
      if (result !== 0) return { status: result === 'timeout' ? 'timeout' : 'build_failure' };
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { status: 'timeout' };
    const code = await invoke(root, temp, Math.min(45000, remaining));
    if (code === 'timeout') return { status: code };
    const out = path.join(temp, 'result.json');
    if (!fs.existsSync(out)) return { status: 'invalid', code };
    return classify(JSON.parse(fs.readFileSync(out, 'utf8')), code, root);
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

async function execute(files, plan, runOne = run) {
  const report = { plan, state: 'skipped', results: [] };
  if (!plan.points.length) return report;
  const end = Date.now() + 300000;
  report.state = 'incomplete';
  const baseline = report.baseline = await runOne(files, null, end - 45000, plan.build);
  if (baseline.status !== 'survived') return report;
  for (const [index, point] of plan.points.entries()) {
    if (Date.now() >= end - 45000) break;
    const row = await runOne(files, point, end - 45000, plan.build);
    if (['survived','test_failure'].includes(row.status) && row.suite !== baseline.suite) row.status = 'drift';
    report.results.push({ index, ...row });
  }
  report.restored = await runOne(files, null, end, plan.build);
  if (report.results.length === plan.points.length && isDeepStrictEqual(report.restored, baseline))
    report.state = 'complete';
  return report;
}

function readReport(file, plan) {
  check(path.relative(process.cwd(), fs.realpathSync(file)).startsWith('../'), 'use an external report');
  const raw = fs.readFileSync(file);
  check(sha(raw) === process.env.TEA_MUTATION_SHA256, 'missing or mismatched trusted digest');
  const { state, plan: saved, baseline, restored, results } = JSON.parse(raw);
  check(state === 'complete' && isDeepStrictEqual(saved, plan), 'stale or incomplete report');
  check(baseline.status === 'survived' && baseline.passed > 0 && baseline.failed === 0 &&
    baseline.suite && isDeepStrictEqual(restored, baseline), 'invalid controls');
  check(results.length === plan.points.length && results.length > 0, 'invalid result count');
  const warnings = [];
  results.forEach((r, i) => {
    check(r.index === i && ['test_failure','survived','timeout','build_failure','invalid','drift'].includes(r.status), 'invalid row');
    const { file, line, kind } = plan.points[i];
    if (r.status === 'survived') {
      const { index, ...control } = r;
      check(isDeepStrictEqual(control, baseline), 'suite drift');
      warnings.push({ file, line, severity: 'warn', message: 'Survived ' + kind + ' probe (#' + i + ')' });
    }
  });
  return warnings;
}

function options() {
  const { values: args } = parseArgs({ options: {
    build: { type:'boolean' }, base: { type: 'string' }, limit: { type: 'string', default: '4' }, read: { type: 'string' },
    plugin: { type: 'string' }, help: { type: 'boolean' }
  } });
  if (args.help) return args;
  const limit = Number(args.limit);
  check(args.base && Number.isInteger(limit) && limit > 0 && limit <= 100, 'need --base and limit 1..100');
  check(!(args.read && args.plugin) && (!process.env.TEA_GUARD_MODE ||
    (args.plugin && process.env.TEA_GUARD_MODE === 'all')), 'use --plugin with check --all only');
  return { ...args, limit };
}

async function main() {
  const args = options();
  if (args.help) return console.log('node ts-mutation.cjs --base <ancestor> [--build] [--limit 1..100] [--read report | --plugin report]');
  const { limit } = args;
  const head = revision('HEAD'), base = revision(args.base);
  clean(head);
  git('merge-base', '--is-ancestor', base, head);
  const files = snapshot(head);
  const vitest = JSON.parse(fs.readFileSync('node_modules/vitest/package.json', 'utf8')).version;
  check(/^[34]\./.test(vitest) && fs.lstatSync('node_modules').isDirectory(), 'need local Vitest 3 or 4');
  const build = args.build ? [fs.realpathSync(path.join(path.dirname(process.execPath), 'npm')),
    '--offline', '--ignore-scripts', 'run', 'build'] : null;
  const plan = { build, version: 1, runner: sha(fs.readFileSync(__filename)), head, base, limit, command,
    node: process.version, typescript: ts.version, vitest, platform: process.platform, arch: process.arch,
    ...select(files, base, head, limit) };
  const reader = args.read ?? args.plugin;
  if (reader === undefined && plan.points.length) validateDependencies(fs.realpathSync('node_modules'));
  const result = reader !== undefined ? readReport(reader, plan) : await execute(files, plan);
  clean(head);
  console.log(JSON.stringify(result));
  if (result.state === 'incomplete') process.exitCode = 2;
}

if (require.main === module) main().catch(err => {
  console.error('Mutation evidence unavailable:', err.message);
  if (process.argv.includes('--plugin')) console.log('[]');
  else process.exitCode = 2;
});
module.exports = { validateDependencies, candidates, classify, execute, readReport, select, sha };
