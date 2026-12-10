import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'shell-ops');
const binDir = path.join(base, 'bin');
fs.mkdirSync(binDir, { recursive: true });

function installTool(name, body, mode = 0o755) {
  const full = path.join(binDir, name);
  fs.writeFileSync(full, `#!/usr/bin/env node\n${body}\n`, { mode });
  fs.chmodSync(full, mode);
  return full;
}

installTool(
  'emit-args',
  'process.stdout.write(JSON.stringify({ argv: process.argv.slice(2), foo: process.env.FOO ?? null, bar: process.env.BAR ?? null }));',
);
installTool('emit-lines', "process.stdout.write(process.argv.slice(2).join('\\n') + '\\n');");
installTool(
  'upper',
  "const ch = []; process.stdin.on('data', (d) => ch.push(d)); process.stdin.on('end', () => process.stdout.write(Buffer.concat(ch).toString('utf8').toUpperCase()));",
);
installTool(
  'rev-csv',
  "const ch = []; process.stdin.on('data', (d) => ch.push(d)); process.stdin.on('end', () => { const d = Buffer.concat(ch).toString('utf8').trim(); process.stdout.write(d.split('\\n').reverse().join(',')); });",
);
installTool(
  'split-io',
  "process.stdout.write(process.argv[2] || ''); process.stderr.write(process.argv[3] || ''); process.exit(Number(process.argv[4] || 0));",
);
installTool(
  'cat-in',
  "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(0, 'utf8'));",
);
installTool('no-exec', "process.stdout.write('should-not-run');", 0o644);

const entryScript = path.join(base, 'entry.cjs');
fs.writeFileSync(
  entryScript,
  "process.stdout.write('entry:' + process.argv.slice(2).join('|'));\n",
);

const binDir2 = path.join(base, 'bin2');
fs.mkdirSync(binDir2, { recursive: true });
const fallbackFull = path.join(binDir2, 'no-exec');
fs.writeFileSync(fallbackFull, "#!/usr/bin/env node\nprocess.stdout.write('fallback-ok');\n", {
  mode: 0o755,
});
fs.chmodSync(fallbackFull, 0o755);

const toolPath = [binDir, path.dirname(process.execPath), '/bin', process.env.PATH || '']
  .filter(Boolean)
  .join(':');

function runSh(script, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('sh', ['-c', script], {
      cwd: base,
      env: { ...process.env, PATH: toolPath, ...extraEnv },
    });
    const out = [];
    const err = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        hasStderr: Buffer.concat(err).length > 0,
      });
    });
  });
}

// 1. Single quotes, double quotes, backslash escapes, and command-local env assignments.
const quotesRaw = await runSh(
  `FOO=local-one BAR="two  spaces" emit-args '$LIT' "double  space" "esc:\\"\\$\\\\" back\\ slash 'a"b'`,
);
const quotes = { code: quotesRaw.code, parsed: JSON.parse(quotesRaw.stdout) };

// 2. Command-local env assignment does not leak into the following && command.
const scopedRaw = await runSh('FOO=temp split-io "" "" 0 && emit-args after');
const scoped = { code: scopedRaw.code, parsed: JSON.parse(scopedRaw.stdout) };

// 3. && and || conditional chaining.
const andOk = await runSh('split-io "a" "" 0 && split-io "b" "" 0');
const andSkip = await runSh('split-io "a" "" 3 && split-io "b" "" 0');
const orRun = await runSh('split-io "a" "" 2 || split-io "b" "" 0');
const orSkip = await runSh('split-io "a" "" 0 || split-io "b" "" 0');

// 4. Multi-stage pipeline and exit status propagation from final stage.
const pipe3 = await runSh('emit-lines alpha beta gamma | upper | rev-csv');
const pipeFail = await runSh('split-io "x" "" 0 | split-io "" "" 5');

// 5. Redirects: > (create/truncate), >> (append), < (stdin), 2> (stderr), 2>> (stderr append).
const r1 = await runSh(
  'emit-lines first > out.txt && emit-lines second >> out.txt && cat-in < out.txt',
);
const r2 = await runSh(
  'split-io "O1" "E1" 0 > sep.out 2> sep.err && split-io "O2" "E2" 0 >> sep.out 2>> sep.err',
);

// 6. Direct `node <entry-file>` invocation with quoted args.
const nodeEntry = await runSh(`node "${entryScript}" "hello world" 'x y'`);

// 7. Executable bit check (126 via slash path, since bare-name non-exec exit differs
// between bash/scoped-sh 126 and dash 127), bare non-exec fallback, and missing command (127).
const nonExec = await runSh('./bin/no-exec');
const nonExecBare = await runSh('no-exec');
const nonExecFallback = await runSh('no-exec', { PATH: `${binDir}:${binDir2}:${toolPath}` });
const missing = await runSh('definitely-no-such-cmd');

console.log(
  JSON.stringify({
    quotes,
    scoped,
    andOk,
    andSkip,
    orRun,
    orSkip,
    pipe3,
    pipeFailCode: pipeFail.code,
    r1,
    r2Code: r2.code,
    outFile: fs.readFileSync(path.join(base, 'out.txt'), 'utf8'),
    sepOut: fs.readFileSync(path.join(base, 'sep.out'), 'utf8'),
    sepErr: fs.readFileSync(path.join(base, 'sep.err'), 'utf8'),
    nodeEntry,
    nonExecCode: nonExec.code,
    nonExecBareFailed: nonExecBare.code === 126 || nonExecBare.code === 127,
    nonExecFallback,
    missingCode: missing.code,
  }),
);
