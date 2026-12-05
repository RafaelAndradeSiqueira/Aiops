#!/usr/bin/env node
// Uso: pnpm --filter @aiops/demo-api scenario <cenário|list> [on|off]
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(import.meta.dirname, '../../../.env');
if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
    if (m && !process.env[m[1]]) process.env[m[1]] = m[2];
  }
}
const base = process.env.DEMO_API_URL ?? 'http://localhost:4000';
const headers = { 'x-lab-admin-token': process.env.LAB_ADMIN_TOKEN ?? '', 'content-type': 'application/json' };
const [id, action] = process.argv.slice(2);

if (!id || id === 'list') {
  const res = await fetch(`${base}/lab/scenarios`, { headers });
  const list = await res.json();
  if (!res.ok) throw new Error(JSON.stringify(list));
  for (const s of list) console.log(`${s.enabled ? '●' : '○'} ${s.id.padEnd(22)} ${s.title}`);
} else {
  const verb = action === 'off' ? 'disable' : 'enable';
  const res = await fetch(`${base}/lab/scenarios/${id}/${verb}`, { method: 'POST', headers });
  console.log(res.status, await res.text());
  if (!res.ok) process.exit(1);
}
