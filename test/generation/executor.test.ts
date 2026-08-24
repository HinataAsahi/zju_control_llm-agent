import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import type { GeneratedToolBundle } from '../../src/generation/materializer.js';
import { executeGeneratedTool, setGeneratedSpawnForTesting } from '../../src/generation/executor.js';

function bundle(overrides: Partial<GeneratedToolBundle['execution']['limits']> = {}): GeneratedToolBundle {
  return {
    schemaVersion: 1,
    tool: { name: 'jq_query_generated', description: 'Query JSON.' },
    inputSchema: {
      type: 'object',
      properties: {
        filter: { type: 'string', minLength: 1, 'x-maxUtf8Bytes': 4096 },
        source: {
          oneOf: [
            {
              type: 'object', properties: { type: { const: 'inline' }, data: {} },
              required: ['type', 'data'], additionalProperties: false
            },
            {
              type: 'object', properties: { type: { const: 'file' }, path: { type: 'string', minLength: 1 } },
              required: ['type', 'path'], additionalProperties: false
            }
          ]
        }
      },
      required: ['filter', 'source'],
      additionalProperties: false
    },
    outputSchema: { oneOf: [] },
    execution: {
      schemaVersion: 1,
      cliName: 'jq',
      cliVersion: '1.8.2',
      irHash: '1'.repeat(64),
      profileHash: '2'.repeat(64),
      shell: false,
      hardening: { isolatedModuleSearch: true },
      fixedArgv: ['--compact-output', '--'],
      argv: [{ field: 'filter', capabilityId: 'filter', position: 0 }],
      stdin: { field: 'source', encoding: 'json' },
      output: { type: 'json-lines' },
      limits: { timeoutMs: 5000, inputBytes: 1024 * 1024, outputBytes: 1024 * 1024, ...overrides }
    }
  };
}

test('executes an approved inline JSON binding through jq', async () => {
  const result = await executeGeneratedTool({
    bundle: bundle(),
    executable: 'jq',
    root: process.cwd(),
    input: { filter: '.users | length', source: { type: 'inline', data: { users: [1, 2, 3] } } }
  });

  assert.deepEqual(result, { ok: true, values: [3], exitCode: 0 });
});

test('uses declarative argv with isolated module search and a narrow environment', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => true
  }) as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough
  };
  let invocation: { executable: string; args: readonly string[]; options: Parameters<typeof spawn>[2] } | undefined;
  t.after(setGeneratedSpawnForTesting((executable, args, options) => {
    invocation = { executable, args, options };
    return child;
  }));

  const execution = executeGeneratedTool({
    bundle: bundle(), executable: '/usr/bin/jq', root: process.cwd(),
    input: { filter: '.name', source: { type: 'inline', data: { name: 'Ada' } } }
  });
  for (let attempt = 0; attempt < 50 && !invocation; attempt += 1) {
    await new Promise<void>(resolve => setTimeout(resolve, 2));
  }
  assert.ok(invocation);
  child.stdout.end('"Ada"\n');
  child.emit('close', 0);
  assert.deepEqual(await execution, { ok: true, values: ['Ada'], exitCode: 0 });

  assert.equal(invocation.executable, '/usr/bin/jq');
  assert.equal(invocation.args?.[0], '--compact-output');
  assert.equal(invocation.args?.[1], '--library-path');
  assert.equal(typeof invocation.args?.[2], 'string');
  assert.deepEqual(invocation.args?.slice(3), ['--', '.name']);
  assert.equal(invocation.options?.shell, false);
  assert.equal(invocation.options?.cwd, invocation.args?.[2]);
  assert.deepEqual(Object.keys(invocation.options?.env ?? {}).sort(), ['LANG', 'LC_ALL', 'PATH']);
});

test('blocks jq modules placed in the caller-controlled root', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'generated-jq-root-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'probe.jq'), 'def probe: 42;\n');

  assert.deepEqual(await executeGeneratedTool({
    bundle: bundle(), executable: 'jq', root,
    input: { filter: 'include "probe"; probe', source: { type: 'inline', data: null } }
  }), {
    ok: false, error: { code: 'JQ_SYNTAX_ERROR', message: 'Generated jq filter has invalid syntax.' }, exitCode: 3
  });
});

test('rejects unknown input fields and oversized UTF-8 arguments before spawning', async (t) => {
  let spawned = false;
  t.after(setGeneratedSpawnForTesting(() => {
    spawned = true;
    throw new Error('must not spawn');
  }));

  assert.deepEqual(await executeGeneratedTool({
    bundle: bundle(), executable: 'jq', root: process.cwd(),
    input: { filter: '.', source: { type: 'inline', data: null }, extra: true }
  }), {
    ok: false, error: { code: 'INVALID_INPUT', message: 'Generated tool input is invalid.' }, exitCode: null
  });
  assert.deepEqual(await executeGeneratedTool({
    bundle: {
      ...bundle(),
      inputSchema: {
        ...bundle().inputSchema,
        properties: {
          ...bundle().inputSchema.properties,
          filter: { type: 'string', minLength: 1, 'x-maxUtf8Bytes': 4 }
        }
      }
    }, executable: 'jq', root: process.cwd(),
    input: { filter: '你好', source: { type: 'inline', data: null } }
  }), {
    ok: false, error: { code: 'INVALID_INPUT', message: 'Generated tool input is invalid.' }, exitCode: null
  });
  assert.equal(spawned, false);
});

test('enforces the generated JSON source variants before file access', async (t) => {
  let spawned = false;
  t.after(setGeneratedSpawnForTesting(() => {
    spawned = true;
    throw new Error('must not spawn');
  }));
  const inlineOnly = bundle();
  inlineOnly.inputSchema.properties.source = {
    oneOf: [{
      type: 'object', properties: { type: { const: 'inline' }, data: {} },
      required: ['type', 'data'], additionalProperties: false
    }]
  };

  assert.deepEqual(await executeGeneratedTool({
    bundle: inlineOnly, executable: 'jq', root: process.cwd(),
    input: { filter: '.', source: { type: 'file', path: 'data.json' } }
  }), {
    ok: false, error: { code: 'INVALID_INPUT', message: 'Generated tool input is invalid.' }, exitCode: null
  });
  assert.equal(spawned, false);
});

test('rejects absolute, traversal, and oversized file paths before spawning', async (t) => {
  let spawned = false;
  t.after(setGeneratedSpawnForTesting(() => {
    spawned = true;
    throw new Error('must not spawn');
  }));

  for (const path of ['/tmp/data.json', '../data.json', `data-${'a'.repeat(4096)}.json`]) {
    assert.deepEqual(await executeGeneratedTool({
      bundle: bundle(), executable: 'jq', root: process.cwd(),
      input: { filter: '.', source: { type: 'file', path } }
    }), {
      ok: false, error: { code: 'INVALID_INPUT', message: 'Generated tool input is invalid.' }, exitCode: null
    });
  }
  assert.equal(spawned, false);
});

test('maps nonzero exits, timeouts, and output overflow to stable errors', async () => {
  assert.deepEqual(await executeGeneratedTool({
    bundle: bundle(), executable: 'jq', root: process.cwd(),
    input: { filter: 'if', source: { type: 'inline', data: null } }
  }), {
    ok: false, error: { code: 'JQ_SYNTAX_ERROR', message: 'Generated jq filter has invalid syntax.' }, exitCode: 3
  });

  assert.deepEqual(await executeGeneratedTool({
    bundle: bundle(), executable: 'jq', root: process.cwd(),
    input: { filter: '.[]', source: { type: 'inline', data: 1 } }
  }), {
    ok: false, error: { code: 'JQ_RUNTIME_ERROR', message: 'Generated jq execution failed at runtime.' }, exitCode: 5
  });

  assert.deepEqual(await executeGeneratedTool({
    bundle: bundle({ timeoutMs: 100 }), executable: 'jq', root: process.cwd(),
    input: { filter: 'def forever: forever; forever', source: { type: 'inline', data: null } }
  }), {
    ok: false, error: { code: 'TIMEOUT', message: 'Generated CLI execution timed out.' }, exitCode: null
  });

  assert.deepEqual(await executeGeneratedTool({
    bundle: bundle({ outputBytes: 8 }), executable: 'jq', root: process.cwd(),
    input: { filter: 'range(0; 100)', source: { type: 'inline', data: null } }
  }), {
    ok: false, error: { code: 'OUTPUT_LIMIT', message: 'Generated CLI output exceeded its limit.' }, exitCode: null
  });
});

test('keeps generic CLI exits generic outside jq profiles', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => true
  }) as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough
  };
  t.after(setGeneratedSpawnForTesting(() => child));
  const genericBundle = bundle();
  genericBundle.execution.cliName = 'other-cli';
  const execution = executeGeneratedTool({
    bundle: genericBundle, executable: '/usr/bin/other-cli', root: process.cwd(),
    input: { filter: '.', source: { type: 'inline', data: 1 } }
  });
  await new Promise<void>(resolve => setTimeout(resolve, 10));
  child.emit('close', 2);

  assert.deepEqual(await execution, {
    ok: false, error: { code: 'CLI_EXIT', message: 'Generated CLI execution failed.' }, exitCode: 2
  });
});

test('does not count drained stderr diagnostics against the stdout limit', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => true
  }) as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough
  };
  t.after(setGeneratedSpawnForTesting(() => child));

  const execution = executeGeneratedTool({
    bundle: bundle({ outputBytes: 8 }), executable: '/usr/bin/jq', root: process.cwd(),
    input: { filter: '.', source: { type: 'inline', data: 1 } }
  });
  await new Promise<void>(resolve => setTimeout(resolve, 10));
  child.stderr.write('diagnostic output larger than eight bytes');
  child.stdout.end('1\n');
  child.emit('close', 0);

  assert.deepEqual(await execution, { ok: true, values: [1], exitCode: 0 });
});

test('keeps timeout authoritative when the killed process closes with zero', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => {
      queueMicrotask(() => child.emit('close', 0));
      return true;
    }
  }) as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough
  };
  t.after(setGeneratedSpawnForTesting(() => child));

  const execution = executeGeneratedTool({
    bundle: bundle({ timeoutMs: 5 }), executable: '/usr/bin/jq', root: process.cwd(),
    input: { filter: '.', source: { type: 'inline', data: 1 } }
  });

  assert.deepEqual(await execution, {
    ok: false, error: { code: 'TIMEOUT', message: 'Generated CLI execution timed out.' }, exitCode: null
  });
});

test('rejects one stdout chunk larger than the remaining output budget', async (t) => {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill: () => true
  }) as unknown as ChildProcessWithoutNullStreams & {
    stdin: PassThrough; stdout: PassThrough; stderr: PassThrough
  };
  t.after(setGeneratedSpawnForTesting(() => child));

  const execution = executeGeneratedTool({
    bundle: bundle({ outputBytes: 8 }), executable: '/usr/bin/jq', root: process.cwd(),
    input: { filter: '.', source: { type: 'inline', data: 1 } }
  });
  await new Promise<void>(resolve => setTimeout(resolve, 10));
  child.stdout.write(Buffer.alloc(9, 0x31));
  child.emit('close', 0);

  assert.deepEqual(await execution, {
    ok: false, error: { code: 'OUTPUT_LIMIT', message: 'Generated CLI output exceeded its limit.' }, exitCode: null
  });
});
