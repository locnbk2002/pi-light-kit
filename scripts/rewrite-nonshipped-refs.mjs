#!/usr/bin/env node
// Replace backticked mentions of AgentKit skills pi-light-kit does not ship
// with the tool, agent or skill that covers them (scripts/agentkit-name-map.json).
// Idempotent: replacement text never contains a mapped name.
// Usage: node scripts/rewrite-nonshipped-refs.mjs [--check] [file ...]
// With files, only those are rewritten (the sync passes the files it touched).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const map = JSON.parse(fs.readFileSync(path.join(root, 'scripts/agentkit-name-map.json'), 'utf8'));
const check = process.argv.includes('--check');
const ROOTS = ['skills', 'agents', 'rules'];
const EXTENSIONS = new Set(['.md', '.cjs', '.mjs', '.js', '.ts', '.py', '.sh', '.json']);

function* walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (EXTENSIONS.has(path.extname(entry.name))) yield full;
  }
}

function* targets() {
  const files = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
  if (files.length) {
    for (const file of files) if (EXTENSIONS.has(path.extname(file))) yield path.resolve(file);
    return;
  }
  for (const base of ROOTS) {
    const dir = path.join(root, base);
    if (fs.existsSync(dir)) yield* walk(dir);
  }
}

const changed = [];
{
  for (const file of targets()) {
    if (!fs.existsSync(file)) continue;
    const before = fs.readFileSync(file, 'utf8');
    let after = before;
    for (const [name, replacement] of Object.entries(map.replace)) {
      after = after.split('`' + name + '`').join(replacement);
    }
    if (after !== before) {
      changed.push(path.relative(root, file));
      if (!check) fs.writeFileSync(file, after);
    }
  }
}

for (const file of changed) console.log(`${check ? 'would rewrite' : 'rewrote'} ${file}`);
if (check && changed.length) process.exit(1);
