import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { GeneratedToolBundle } from '../../src/generation/materializer.js';
import { DEFAULT_LIMITS } from '../../src/mcp/config.js';
import { createServer } from '../../src/mcp/server.js';

async function withClient(
  t: test.TestContext,
  run: (client: Client) => Promise<void>
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'jq-mcp-server-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'users.json'), '{"users":["Alice","Bob"]}\n');

  const client = new Client(
    { name: 'jq-mcp-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'legacy' } }
  );
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve('dist/src/mcp/server.js'), '--root', root]
  });

  try {
    await client.connect(transport);
    await run(client);
  } finally {
    await client.close();
  }
}

async function runProcess(args: string[]): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}> {
  const child = spawn(process.execPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
  child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));

  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => {
      resolve({
        code,
        signal,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: Buffer.concat(stderr).toString('utf8')
      });
    });
  });
}

function generatedBundle(): GeneratedToolBundle {
  return {
    schemaVersion: 1,
    tool: { name: 'jq_query_generated', description: 'Run an approved generated jq query.' },
    inputSchema: {
      type: 'object',
      properties: {
        filter: {
          type: 'string', description: 'jq filter.', minLength: 1, 'x-maxUtf8Bytes': 4096
        },
        source: {
          description: 'JSON source.',
          oneOf: [
            {
              type: 'object',
              properties: {
                type: { const: 'inline' },
                data: { type: ['object', 'array', 'string', 'number', 'boolean', 'null'] }
              },
              required: ['type', 'data'], additionalProperties: false
            },
            {
              type: 'object',
              properties: { type: { const: 'file' }, path: { type: 'string', minLength: 1 } },
              required: ['type', 'path'], additionalProperties: false
            }
          ],
          discriminator: { propertyName: 'type' }
        }
      },
      required: ['filter', 'source'], additionalProperties: false
    },
    outputSchema: {
      oneOf: [
        {
          type: 'object',
          properties: { ok: { const: true }, values: { type: 'array', items: {} }, exitCode: { const: 0 } },
          required: ['ok', 'values', 'exitCode'], additionalProperties: false
        },
        {
          type: 'object',
          properties: {
            ok: { const: false }, error: { type: 'object' }, exitCode: { type: ['integer', 'null'] }
          },
          required: ['ok', 'error', 'exitCode'], additionalProperties: false
        }
      ]
    },
    execution: {
      schemaVersion: 1, cliName: 'jq', cliVersion: '1.8.2',
      irHash: '1'.repeat(64), profileHash: '2'.repeat(64), shell: false,
      hardening: { isolatedModuleSearch: true }, fixedArgv: ['--compact-output', '--'],
      argv: [{ field: 'filter', capabilityId: 'filter', position: 0 }],
      stdin: { field: 'source', encoding: 'json' }, output: { type: 'json-lines' },
      limits: { timeoutMs: 5000, inputBytes: 1024 * 1024, outputBytes: 1024 * 1024 }
    }
  };
}

test('registers the approved generated tool beside the baseline with equivalent results', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'jq-generated-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer({ root, jqExecutable: 'jq', limits: DEFAULT_LIMITS }, generatedBundle());
  const client = new Client(
    { name: 'generated-jq-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'legacy' } }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['jq_query', 'jq_query_generated']);
  const input = {
    filter: '.users | length', source: { type: 'inline', data: { users: ['Alice', 'Bob'] } }
  };
  const baseline = await client.callTool({ name: 'jq_query', arguments: input });
  const generated = await client.callTool({ name: 'jq_query_generated', arguments: input });

  assert.deepEqual(generated.structuredContent, baseline.structuredContent);
  assert.deepEqual(generated.structuredContent, { ok: true, values: [2], exitCode: 0 });
});

test('isolates the generated tool from the baseline tool', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'jq-generated-only-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const server = createServer({
    root, jqExecutable: 'jq', limits: DEFAULT_LIMITS, toolMode: 'generated'
  }, generatedBundle());
  const client = new Client(
    { name: 'generated-only-test-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'legacy' } }
  );
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await client.close();
    await server.close();
  });
  await server.connect(serverTransport);
  await client.connect(clientTransport);

  const tools = await client.listTools();
  assert.deepEqual(tools.tools.map(tool => tool.name), ['jq_query_generated']);
});

test('runs startup validation through a symlinked entrypoint', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'jq-mcp-server-link-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const entrypoint = join(directory, 'server-link.js');
  await symlink(resolve('dist/src/mcp/server.js'), entrypoint);

  const result = await runProcess([entrypoint]);

  assert.equal(result.code, 1);
  assert.equal(result.signal, null);
  assert.equal(result.stdout, '');
  assert.equal(
    result.stderr,
    'Expected --root <path> [--generation-root <repository-path>] '
    + '[--tool-mode baseline|generated|both].\n'
  );
});

test('advertises exactly the jq_query tool', async (t) => {
  await withClient(t, async (client) => {
    const result = await client.listTools();
    assert.deepEqual(result.tools.map(tool => tool.name), ['jq_query']);
  });
});

test('advertises the discriminated jq input schema', async (t) => {
  await withClient(t, async (client) => {
    const result = await client.listTools();
    const schema = JSON.stringify(result.tools[0]?.inputSchema);
    assert.match(schema, /inline/);
    assert.match(schema, /file/);
    assert.match(schema, /oneOf|anyOf/);
  });
});

test('runs jq for inline JSON through MCP stdio', async (t) => {
  await withClient(t, async (client) => {
    const result = await client.callTool({
      name: 'jq_query',
      arguments: {
        filter: '.users | length',
        source: { type: 'inline', data: { users: ['Alice', 'Bob'] } }
      }
    });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { ok: true, values: [2], exitCode: 0 });
  });
});

test('runs jq for allowed file JSON through MCP stdio', async (t) => {
  await withClient(t, async (client) => {
    const result = await client.callTool({
      name: 'jq_query',
      arguments: {
        filter: '.users[0]',
        source: { type: 'file', path: 'users.json' }
      }
    });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { ok: true, values: ['Alice'], exitCode: 0 });
  });
});

test('rejects malformed jq input through SDK validation', async (t) => {
  await withClient(t, async (client) => {
    const result = await client.callTool({
      name: 'jq_query',
      arguments: {
        filter: '.',
        source: { type: 'file', data: {} }
      }
    });
    assert.equal(result.isError, true);
  });
});

test('returns PATH_NOT_ALLOWED for traversal file input', async (t) => {
  await withClient(t, async (client) => {
    const result = await client.callTool({
      name: 'jq_query',
      arguments: {
        filter: '.',
        source: { type: 'file', path: '../outside.json' }
      }
    });
    assert.equal(result.isError, true);
    assert.deepEqual(result.structuredContent, {
      ok: false,
      error: { code: 'PATH_NOT_ALLOWED', message: 'Path not allowed: ../outside.json' },
      exitCode: null
    });
  });
});
