import assert from 'node:assert/strict';
import test from 'node:test';
import { createDeterministicReviewChecks } from '../../src/generation/deterministic-review.js';
import type { GeneratedToolBundle } from '../../src/generation/materializer.js';

function bundle(): GeneratedToolBundle {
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
              type: 'object',
              properties: {
                type: { const: 'inline' },
                data: {
                  type: ['object', 'array', 'string', 'number', 'boolean', 'null'],
                  description: 'The JSON value to query.'
                }
              },
              required: ['type', 'data'],
              additionalProperties: false
            },
            {
              type: 'object',
              properties: {
                type: { const: 'file' },
                path: {
                  type: 'string', minLength: 1, maxLength: 4096, 'x-maxUtf8Bytes': 4096,
                  pattern: '^(?!/).+$', description: 'A bounded root-relative path.'
                }
              },
              required: ['type', 'path'],
              additionalProperties: false
            }
          ]
        }
      },
      required: ['filter', 'source'],
      additionalProperties: false
    },
    outputSchema: {
      oneOf: [
        {
          type: 'object', properties: { ok: { const: true }, values: {}, exitCode: { const: 0 } },
          required: ['ok', 'values', 'exitCode']
        },
        {
          type: 'object', properties: { ok: { const: false }, error: {}, exitCode: {} },
          required: ['ok', 'error', 'exitCode']
        }
      ]
    },
    execution: {
      schemaVersion: 1,
      cliName: 'jq', cliVersion: '1.8.2', irHash: '1'.repeat(64), profileHash: '2'.repeat(64),
      shell: false, hardening: { isolatedModuleSearch: true },
      fixedArgv: ['--compact-output', '--'],
      argv: [{ field: 'filter', capabilityId: 'filter', position: 0 }],
      stdin: { field: 'source', encoding: 'json' },
      output: { type: 'json-lines' },
      limits: { timeoutMs: 5000, inputBytes: 1024, outputBytes: 8 }
    }
  };
}

test('passes every deterministic contract check for a valid generated bundle', () => {
  const checks = createDeterministicReviewChecks(bundle());

  assert.deepEqual(checks.map(check => check.id), [
    'argv-boundary',
    'single-chunk-output-budget',
    'inline-json-schema',
    'file-source-schema',
    'public-output-envelope'
  ]);
  assert.equal(checks.every(check => check.passed), true);
});

test('fails the check whose exact materialized contract is changed', () => {
  const invalidArgv = bundle();
  invalidArgv.execution.fixedArgv = ['--compact-output'];
  assert.equal(check(invalidArgv, 'argv-boundary'), false);

  const invalidInput = bundle();
  const source = invalidInput.inputSchema.properties.source as { oneOf: Array<Record<string, unknown>> };
  source.oneOf[0] = { type: 'object', properties: { type: { const: 'inline' }, data: {} } };
  assert.equal(check(invalidInput, 'inline-json-schema'), false);

  const invalidOutput = bundle();
  invalidOutput.outputSchema = { oneOf: [] };
  assert.equal(check(invalidOutput, 'public-output-envelope'), false);

  const invalidFile = bundle();
  const fileSource = invalidFile.inputSchema.properties.source as { oneOf: Array<Record<string, unknown>> };
  fileSource.oneOf[1] = { type: 'object', properties: { type: { const: 'file' }, path: { type: 'string' } } };
  assert.equal(check(invalidFile, 'file-source-schema'), false);
});

function check(
  value: GeneratedToolBundle,
  id: ReturnType<typeof createDeterministicReviewChecks>[number]['id']
): boolean | undefined {
  return createDeterministicReviewChecks(value).find(item => item.id === id)?.passed;
}
