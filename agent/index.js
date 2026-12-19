#!/usr/bin/env node
// SmartPrint agent v3 command line.
//   node agent/index.js enroll --url https://your-smartprint-server --code ENROLMENT-CODE
//   node agent/index.js run [--portal 17640] [--simulate]
//   node agent/index.js install-service [--portal 17640] [--dry-run]
//   node agent/index.js status
import { resolve } from 'node:path';
import { mkdirSync } from 'node:fs';
import { AgentCore, sweepCache } from './core.js';
import { createDriver } from './drivers.js';
import { startPortal } from './portal.js';
import { defaultAgentDir, installService } from './service.js';

const argv = process.argv.slice(3);
const args = {};
for (let i = 0; i < argv.length; i++) {
  if (!argv[i].startsWith('--')) continue;
  const key = argv[i].slice(2);
  const next = argv[i + 1];
  if (next && !next.startsWith('--')) { args[key] = next; i++; }
  else args[key] = true;
}

const dir = resolve(typeof args.dir === 'string' ? args.dir : defaultAgentDir());
const command = process.argv[2];

if (command === 'install-service') {
  const result = installService({
    dir,
    portalPort: args.portal ? Number(args.portal) || 17640 : null,
    dryRun: Boolean(args['dry-run'])
  });
  console.log(JSON.stringify({ ok: true, platform: result.platform, target: result.target, installed: result.installed }, null, 2));
  if (args['dry-run']) console.log('\n' + result.content);
  process.exit(0);
}

mkdirSync(dir, { recursive: true });
const log = message => console.log(`[${new Date().toISOString()}] ${message}`);
const core = new AgentCore({ dir, driver: createDriver({ simulate: Boolean(args.simulate) }), url: typeof args.url === 'string' ? args.url : null, log });

if (command === 'enroll') {
  if (!args.url || !args.code) { console.error('Usage: enroll --url <server> --code <enrolment code>'); process.exit(2); }
  const id = await core.enroll(args.code);
  log(`Enrolled as agent ${id}. Start it with: node agent/index.js run`);
  core.close();
} else if (command === 'status') {
  console.log(JSON.stringify({ enrolled: Boolean(core.settings.agentId), server: core.settings.url, agentId: core.settings.agentId, version: core.version, platform: process.platform, pendingJobs: core.liveJournal().length }, null, 2));
  core.close();
} else if (command === 'run') {
  if (!core.settings.agentId) { console.error('This PC is not enrolled yet. Run: enroll --url <server> --code <code>'); process.exit(2); }
  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => stop.abort());
  sweepCache(dir, new Set(core.liveJournal().map(e => e.attempt_id)));
  log(`Agent ${core.settings.agentId} (${process.platform}) running against ${core.settings.url}`);
  if (args.portal) await startPortal(core, { port: Number(args.portal) || 17640, host: typeof args['portal-host'] === 'string' ? args['portal-host'] : '0.0.0.0', log });
  const ended = await core.run({ signal: stop.signal });
  core.close();
  if (ended?.update) process.exit(75); // exit code 75 tells the launcher to start the freshly installed version
} else {
  console.error('Commands: enroll, run, status, install-service');
  process.exit(2);
}
