import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const root = process.env.CONFORMANCE_ROOT || '/work';
const base = path.join(root, 'spawn-stdio');
const subDir = path.join(base, 'subdir');
fs.mkdirSync(subDir, { recursive: true });

const echoScript = path.join(base, 'echo.cjs');
fs.writeFileSync(
  echoScript,
  `
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const input = Buffer.concat(chunks);
  const inverted = Buffer.allocUnsafe(input.length);
  for (let i = 0; i < input.length; i++) inverted[i] = input[i] ^ 0xff;
  process.stdout.write(inverted);
  process.stderr.write('err:' + process.argv.slice(2).join(',') + ':' + (process.env.CUSTOM_FLAG || ''));
});
`,
);

const exitScript = path.join(base, 'exit.cjs');
fs.writeFileSync(
  exitScript,
  `
const fs = require('node:fs');
const code = Number(process.argv[2] || 0);
if (process.argv[3]) fs.writeFileSync(process.argv[3], fs.realpathSync(process.cwd()));
if (process.argv[4] === 'stderr') process.stderr.write('mixed-stderr');
process.exit(code);
`,
);

// 1. Default piped binary stdio (full 0x00..0xff x 4 = 1024 bytes).
const payload = Buffer.alloc(1024);
for (let i = 0; i < payload.length; i++) payload[i] = i & 0xff;

const pipeEvents = [];
const pipeRes = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [echoScript, 'one', 'two'], {
    env: { ...process.env, CUSTOM_FLAG: 'hello-env' },
  });
  let hasPidOnSpawn = false;
  const out = [];
  const err = [];
  child.on('spawn', () => {
    pipeEvents.push('spawn');
    hasPidOnSpawn = typeof child.pid === 'number' && child.pid > 0;
  });
  child.stdout.on('data', (c) => out.push(c));
  child.stderr.on('data', (c) => err.push(c));
  child.on('error', reject);
  let exitInfo = null;
  child.on('exit', (code, signal) => {
    pipeEvents.push('exit');
    exitInfo = { code, signal };
  });
  child.on('close', (code, signal) => {
    pipeEvents.push('close');
    const outBuf = Buffer.concat(out);
    const matches =
      outBuf.length === payload.length && outBuf.every((b, i) => b === (payload[i] ^ 0xff));
    resolve({
      hasPidOnSpawn,
      matches,
      outLen: outBuf.length,
      stderr: Buffer.concat(err).toString('utf8'),
      exitInfo,
      closeInfo: { code, signal },
      exitCodeProp: child.exitCode,
      signalCodeProp: child.signalCode,
    });
  });
  child.stdin.write(payload.subarray(0, 333));
  child.stdin.end(payload.subarray(333));
});

// 2. Non-zero exit code.
const nonZeroRes = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [exitScript, '42']);
  child.on('error', reject);
  child.on('close', (code, signal) => {
    resolve({ code, signal, exitCodeProp: child.exitCode });
  });
});

// 3. stdio: 'ignore' with custom cwd.
const proofFile = path.join(base, 'proof.txt');
const ignoreRes = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [exitScript, '0', proofFile], {
    cwd: subDir,
    stdio: 'ignore',
  });
  const nullHandles = {
    stdin: child.stdin === null,
    stdout: child.stdout === null,
    stderr: child.stderr === null,
  };
  child.on('error', reject);
  child.on('close', (code) => {
    const recorded = fs.readFileSync(proofFile, 'utf8');
    resolve({
      nullHandles,
      code,
      cwdMatches: recorded === fs.realpathSync(subDir),
    });
  });
});

// 4. Mixed stdio array ['pipe', 'ignore', 'pipe'].
const mixedRes = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [exitScript, '0', '', 'stderr'], {
    stdio: ['pipe', 'ignore', 'pipe'],
  });
  const handles = {
    stdin: child.stdin !== null,
    stdout: child.stdout === null,
    stderr: child.stderr !== null,
  };
  const errChunks = [];
  child.stderr.on('data', (c) => errChunks.push(c));
  child.on('error', reject);
  child.on('close', (code) => {
    resolve({ handles, code, stderr: Buffer.concat(errChunks).toString('utf8') });
  });
  child.stdin.end();
});

// 5. Inherit stderr (quiet child so parent output stays clean JSON).
const inheritRes = await new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [exitScript, '0'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
  const stderrIsNull = child.stderr === null;
  child.on('error', reject);
  child.on('close', (code) => resolve({ stderrIsNull, code }));
});

// 6. Missing executable emits ENOENT error.
const missingErr = await new Promise((resolve) => {
  const child = spawn(path.join(base, 'definitely-missing-bin'), []);
  child.on('error', (err) => resolve(err.code || err.name));
});

console.log(
  JSON.stringify({
    pipeRes,
    spawnBeforeExit: pipeEvents.indexOf('spawn') === 0 && pipeEvents.includes('exit'),
    exitBeforeOrWithClose: pipeEvents.indexOf('exit') < pipeEvents.indexOf('close'),
    nonZeroRes,
    ignoreRes,
    mixedRes,
    inheritRes,
    missingErr,
  }),
);
