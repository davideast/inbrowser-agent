import { stripTypeScriptTypes } from 'node:module';
const warnings = [];
process.on('warning', (w) => warnings.push({ name: w.name, message: w.message }));
const out = stripTypeScriptTypes('const x: number = 42; export default x;');
await new Promise((r) => setTimeout(r, 10));
console.log(
  JSON.stringify({
    hasValue: out.includes('42'),
    strippedAnnotation: !out.includes(': number'),
    experimentalWarnings: warnings.filter((w) => w.name === 'ExperimentalWarning').length,
  }),
);
