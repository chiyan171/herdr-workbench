import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { setTimeout as wait } from 'node:timers/promises';
import { windowsDocumentPath } from '../overlay/mods/file-explorer/docs.js';

test('Windows routes local documents with literal paths, excluding commands and remote files', () => {
  for (const ext of ['ppt', 'PPTX', 'pdf', 'HTML', 'docx', 'xlsx']) {
    const file = `C:/Demo & 示例/Report.${ext}`;
    assert.equal(windowsDocumentPath(file, 'windows'), path.win32.normalize(file));
    assert.equal(windowsDocumentPath(file, 'windows', 'remote'), null);
    assert.equal(windowsDocumentPath(file, 'macos'), null);
  }
  for (const file of ['C:/Doc.pdf.exe', 'https://example.org/a.pdf', '/tmp/a.pdf']) {
    assert.equal(windowsDocumentPath(file, 'windows'), null);
  }
});

test('Native Node launches prompt store, session index and detached scheduler in a clean profile', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'workbench 示例 '));
  const run = (script, ...args) => execFileSync(process.execPath,
    [path.resolve(import.meta.dirname, '../overlay/mods', script), ...args], {
      env: { ...process.env, HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, '.codex') }, timeout: 15000,
    });
  const state = path.join(root, 'daemon.json');
  try {
    const store = path.join(root, 'prompts.json');
    run('prompt-manager/store.mjs', 'load', '--store', store);
    assert.ok(JSON.parse(fs.readFileSync(store)).prompts.length > 0);
    const index = path.join(root, 'index.json');
    run('session-manager/session-index.mjs', index);
    assert.ok(Array.isArray(JSON.parse(fs.readFileSync(index)).sessions));
    run('scheduler/scheduler-daemon.mjs', state, root, '--detach');
    for (let i = 0; i < 200 && !fs.existsSync(state); i++) await wait(50);
    const {port, token} = JSON.parse(fs.readFileSync(state));
    const request = (route, method) => fetch(`http://127.0.0.1:${port}/${route}`, {
      method, headers: { 'x-sched-token': token }, signal: AbortSignal.timeout(5000),
    });
    try {
      const health = await (await request('health', 'GET')).json();
      assert.equal(health.ok, true);
      assert.equal(health.jobs, 0);
    } finally {
      assert.ok((await request('shutdown', 'POST')).ok);
      for (let i = 0; i < 40 && fs.existsSync(state); i++) await wait(50);
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
