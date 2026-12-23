#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const pluginRoot = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const localCli = path.join(pluginRoot, 'dist', 'cli', 'index.js');

const run = (cmd, args) =>
  spawnSync(cmd, args, {
    cwd: pluginRoot,
    stdio: ['inherit', 'pipe', 'ignore'],
    encoding: 'utf8',
    timeout: 12_000,
    shell: process.platform === 'win32' && cmd === 'recall',
  });

const res = fs.existsSync(localCli)
  ? run(process.execPath, [localCli, 'checkpoint', '--hook'])
  : run('recall', ['checkpoint', '--hook']);

const out = res.status === 0 ? (res.stdout ?? '').trim() : '';
process.stdout.write(`${out || '{}'}\n`);
