#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const envPath = resolve(import.meta.dirname, '../../../.env');

if (existsSync(envPath)) {
  for (const line of readFileSync(envPath, 'utf8').split(/\r?\n/)) {
    const match = line.match(/^([A-Z0-9_]+)=(.*)$/);

    if (match && !process.env[match[1]]) process.env[match[1]] = match[2];
  }
}

const baseUrl = process.env.DEMO_API_URL ?? 'http://localhost:4000';
const headers = { 'x-lab-admin-token': process.env.LAB_ADMIN_TOKEN ?? '', 'content-type': 'application/json' };
const [id, action] = process.argv.slice(2);

if (!id || id === 'list') {
  const response = await fetch(`${baseUrl}/lab/scenarios`, { headers });
  const scenarios = await response.json();

  if (!response.ok) throw new Error(JSON.stringify(scenarios));
  for (const scenario of scenarios) console.log(`${scenario.enabled ? '●' : '○'} ${scenario.id.padEnd(22)} ${scenario.title}`);
} else {
  const verb = action === 'off' ? 'disable' : 'enable';
  const response = await fetch(`${baseUrl}/lab/scenarios/${id}/${verb}`, { method: 'POST', headers });

  console.log(response.status, await response.text());
  if (!response.ok) process.exit(1);
}
