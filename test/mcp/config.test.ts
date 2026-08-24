import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { DEFAULT_LIMITS, loadConfig } from '../../src/mcp/config.js';

test('loads a canonical directory root with default settings', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'jq-config-'));
  t.after(() => rm(root, { recursive: true, force: true }));

  const config = await loadConfig(['--root', root]);

  assert.equal(config.root, await realpath(root));
  assert.equal(config.jqExecutable, 'jq');
  assert.deepEqual(config.limits, DEFAULT_LIMITS);
  assert.equal(config.toolMode, 'baseline');
});

test('loads an explicit generation repository root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'jq-config-root-'));
  const generationRoot = await mkdtemp(join(tmpdir(), 'jq-config-generation-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.after(() => rm(generationRoot, { recursive: true, force: true }));

  const config = await loadConfig([
    '--root', root, '--generation-root', generationRoot
  ]);

  assert.equal(config.root, await realpath(root));
  assert.equal(config.generationRoot, await realpath(generationRoot));
  assert.equal(config.toolMode, 'both');

  const generatedOnly = await loadConfig([
    '--tool-mode', 'generated', '--generation-root', generationRoot, '--root', root
  ]);
  assert.equal(generatedOnly.toolMode, 'generated');
});

test('rejects missing, unknown, and empty configuration arguments', async () => {
  await assert.rejects(loadConfig([]), Error);
  await assert.rejects(loadConfig(['--other', 'value']), Error);
  await assert.rejects(loadConfig(['--root', '']), Error);
  await assert.rejects(loadConfig(['--root']), Error);
  await assert.rejects(loadConfig(['--root', '.', '--root', '.']), Error);
  await assert.rejects(loadConfig(['--root', '.', '--generation-root']), Error);
  await assert.rejects(loadConfig(['--root', '.', '--tool-mode', 'generated']), /generation-root/);
  await assert.rejects(
    loadConfig(['--root', '.', '--generation-root', '.', '--tool-mode', 'baseline']),
    /must not use/
  );
  await assert.rejects(loadConfig(['--root', '.', '--tool-mode', 'unknown']), /Tool mode/);
});

test('rejects a root that is a file', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jq-config-'));
  const file = join(directory, 'root-file');
  await writeFile(file, 'not a directory');
  t.after(() => rm(directory, { recursive: true, force: true }));

  await assert.rejects(loadConfig(['--root', file]), Error);
});
