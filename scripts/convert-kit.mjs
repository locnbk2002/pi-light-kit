#!/usr/bin/env node
// Apply the AgentKit text conversion (scripts/agentkit-name-map.json) to the
// kit's own files. Run it after adding a name or wording rule, so the kit says
// what the next sync will expect. It never moves files.
// Usage: node scripts/convert-kit.mjs [--check]
// --check lists files that would change and exits 1 if there are any.
import fs from 'node:fs';
import path from 'node:path';
import { createConversion, listFiles, loadNameMap, ROOT } from './agentkit-conversion.mjs';

const check = process.argv.includes('--check');
const { convertContent } = createConversion(loadNameMap());
// Kit tests are not upstream text, and some name old paths on purpose.
const skip = (rel) => /(^|\/)(node_modules|__pycache__)$/.test(rel) || /^[^/]+\/test$/.test(rel);

let changed = 0;
for (const base of ['skills', 'agents', 'rules', 'extensions']) {
  for (const file of listFiles(path.join(ROOT, base), base === 'extensions' ? skip : (rel) => /(^|\/)(node_modules|__pycache__)$/.test(rel))) {
    const rel = `${base}/${file}`;
    const before = fs.readFileSync(path.join(ROOT, rel));
    const after = convertContent(before, rel);
    if (after.equals(before)) continue;
    changed += 1;
    console.log(`${check ? 'would convert' : 'converted'} ${rel}`);
    if (!check) fs.writeFileSync(path.join(ROOT, rel), after);
  }
}
if (check && changed) process.exit(1);
