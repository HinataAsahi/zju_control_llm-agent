import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import {
  collectReviewImplementation,
  implementationContextForRole
} from '../../src/generation/review-context.js';

const paths = [
  'src/generation/materializer.ts',
  'src/generation/executor.ts',
  'src/generation/execution-contract.ts',
  'src/generation/deterministic-review.ts',
  'src/generation/approved-bundle.ts',
  'src/mcp/source-resolver.ts',
  'src/mcp/config.ts',
  'src/mcp/server.ts',
  'src/mcp/generated-tool.ts',
  'src/mcp/jq-schema.ts',
  'src/agent/mcp-tool-bridge.ts',
  'src/generation/generator.ts'
];

test('collects a stable implementation snapshot and scopes reviewer context', async t => {
  const root = await mkdtemp(join(tmpdir(), 'generation-review-context-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), `// ${path}\n`, 'utf8');
  }

  const snapshot = await collectReviewImplementation(root);
  assert.deepEqual(snapshot.files.map(file => file.path), paths);
  assert.ok(snapshot.files.every(file => /^[a-f0-9]{64}$/.test(file.sha256)));
  assert.equal(implementationContextForRole(snapshot, 'evidence-ir').files.length, 0);
  assert.deepEqual(
    implementationContextForRole(snapshot, 'security-execution').files.map(file => file.path),
    [paths[0], paths[1], paths[2], paths[3], paths[4], paths[5], paths[8]]
  );
  assert.match(
    implementationContextForRole(snapshot, 'mcp-agent').files.map(file => file.path).join(','),
    /mcp-tool-bridge/
  );
  assert.match(
    implementationContextForRole(snapshot, 'mcp-agent').files.map(file => file.path).join(','),
    /generated-tool/
  );
});
