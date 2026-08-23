import assert from 'node:assert/strict';
import { lstat, mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  acquireGenerationLock,
  readGenerationJson,
  writeGenerationJson,
  writeGenerationText
} from '../../src/generation/storage.js';

async function repository(t: test.TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'generation-storage-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('atomically writes private generation artifacts with restrictive permissions', async (t) => {
  const root = await repository(t);
  const jsonPath = await writeGenerationJson(root, 'ir.json', { schemaVersion: 1, value: 'ok' });
  const reportPath = await writeGenerationText(root, 'review.md', '# Review\n');

  assert.deepEqual(await readGenerationJson(root, 'ir.json'), { schemaVersion: 1, value: 'ok' });
  assert.equal(await readFile(reportPath, 'utf8'), '# Review\n');
  assert.equal((await lstat(jsonPath)).mode & 0o777, 0o600);
  assert.equal((await lstat(join(root, '.generation-runs', 'stage-3', 'jq'))).mode & 0o777, 0o700);
});

test('prevents concurrent paid generation stages and releases the lock', async t => {
  const root = await repository(t);
  const release = await acquireGenerationLock(root, 'review');
  await assert.rejects(acquireGenerationLock(root, 'review'), /already running/);
  await release();
  const releaseAgain = await acquireGenerationLock(root, 'review');
  await releaseAgain();
});

test('recovers a lock left by a terminated process', async t => {
  const root = await repository(t);
  const release = await acquireGenerationLock(root, 'review');
  await release();
  const lock = join(root, '.generation-runs', 'stage-3', 'jq', 'review.lock');
  await writeFile(lock, '999999999\n', { mode: 0o600 });

  const releaseRecovered = await acquireGenerationLock(root, 'review');
  await releaseRecovered();
  await assert.rejects(lstat(lock), error => (
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  ));
});

test('rejects unknown artifact names and symlinked storage directories', async (t) => {
  const root = await repository(t);
  await assert.rejects(writeGenerationJson(root, '../outside.json', {}), /Unsafe generation artifact name/);

  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(root, '.generation-runs'));
  await assert.rejects(writeGenerationJson(root, 'ir.json', {}), /Unsafe generation storage directory/);
});
