import assert from 'node:assert/strict';
import test from 'node:test';
import { collectCliEvidence } from '../../src/generation/collector.js';
import { artifactHash } from '../../src/generation/hash.js';
import { createApprovalRecord, verifyApprovalRecord } from '../../src/generation/approval.js';
import { materializeToolBundle } from '../../src/generation/materializer.js';
import { parseToolProfile } from '../../src/generation/profile.js';
import { renderMultiAgentReview, renderProfileReview } from '../../src/generation/review.js';
import {
  REVIEW_ROLES,
  createArtifactHashes,
  createReviewSet,
  parseAdjudication,
  parseAgentReview
} from '../../src/generation/review-protocol.js';
import { parseCliIr } from '../../src/generation/schema.js';

const implementation = { schemaVersion: 1 as const, files: [] };
const deterministicChecks = [
  { id: 'argv-boundary' as const, passed: true, evidence: 'argv ordered' },
  { id: 'single-chunk-output-budget' as const, passed: true, evidence: 'overflow rejected' },
  { id: 'inline-json-schema' as const, passed: true, evidence: 'six JSON types' },
  { id: 'file-source-schema' as const, passed: true, evidence: 'bounded relative path' },
  { id: 'public-output-envelope' as const, passed: true, evidence: 'two envelope variants' }
];

async function fixture() {
  const evidence = await collectCliEvidence({
    cliName: 'jq',
    executable: 'jq',
    collectedAt: new Date('2026-08-14T00:00:00.000Z'),
    runCommand: async (_executable, args) => args[0] === '--version'
      ? { stdout: 'jq-1.8.2\n', stderr: '', exitCode: 0 }
      : {
        stdout: [
          'Usage: jq [options] <jq filter> [file...]',
          '  -n, --null-input      use null as input;',
          '  -c, --compact-output  compact output;',
          '  --                      terminates argument processing;'
        ].join('\n'),
        stderr: '',
        exitCode: 0
      }
  });
  const ir = parseCliIr({
    schemaVersion: 1,
    cliName: 'jq',
    version: '1.8.2',
    evidenceHash: evidence.evidenceHash,
    summary: 'Process JSON input with filters.',
    usageForms: [{
      text: 'jq [options] <jq filter> [file...]',
      evidence: [{ sourceId: 'help', startLine: 1, endLine: 1 }]
    }],
    positionals: [{
      id: 'filter', name: 'jq filter', cardinality: 'one', inferredType: 'string',
      confidence: 'high', uncertainty: null,
      evidence: [{ sourceId: 'help', startLine: 1, endLine: 1 }]
    }],
    options: [
      {
        id: 'null-input', names: ['-n', '--null-input'], takesValue: false,
        valueName: null, inferredType: 'boolean', repeatable: 'unknown',
        description: 'Use null as input.', confidence: 'high', uncertainty: null,
        constraints: [], evidence: [{ sourceId: 'help', startLine: 2, endLine: 2 }]
      },
      {
        id: 'compact-output', names: ['-c', '--compact-output'], takesValue: false,
        valueName: null, inferredType: 'boolean', repeatable: 'unknown',
        description: 'Compact output.', confidence: 'high', uncertainty: null,
        constraints: [], evidence: [{ sourceId: 'help', startLine: 3, endLine: 3 }]
      },
      {
        id: 'end-options', names: ['--'], takesValue: false,
        valueName: null, inferredType: 'boolean', repeatable: 'no',
        description: 'Terminate argument processing.', confidence: 'high', uncertainty: null,
        constraints: [], evidence: [{ sourceId: 'help', startLine: 4, endLine: 4 }]
      }
    ]
  }, evidence);
  return { evidence, ir };
}

function validProfile(irHash: string) {
  return {
    schemaVersion: 1,
    cliName: 'jq',
    irHash,
    tool: {
      name: 'jq_query_generated',
      description: 'Run an approved jq filter against bounded JSON input.'
    },
    capabilityDecisions: [
      {
        kind: 'positional', capabilityId: 'filter', disposition: 'allow', risk: 'medium',
        reason: 'The filter is the core query expression.'
      },
      {
        kind: 'option', capabilityId: 'null-input', disposition: 'deny', risk: 'low',
        reason: 'The wrapper always supplies JSON input.'
      },
      {
        kind: 'option', capabilityId: 'compact-output', disposition: 'allow', risk: 'low',
        reason: 'Compact JSON lines are deterministic to parse.'
      },
      {
        kind: 'option', capabilityId: 'end-options', disposition: 'allow', risk: 'low',
        reason: 'It prevents filters beginning with a dash from becoming options.'
      }
    ],
    inputFields: [
      {
        name: 'filter', description: 'jq filter to execute.', required: true,
        shape: { type: 'string', minLength: 1, maxUtf8Bytes: 4096 }
      },
      {
        name: 'source', description: 'Inline JSON or an allowed JSON file.', required: true,
        shape: { type: 'json-source', allowInline: true, allowFile: true }
      }
    ],
    bindings: {
      fixedOptions: ['compact-output'],
      endOfOptionsCapabilityId: 'end-options',
      argv: [{ field: 'filter', capabilityId: 'filter', position: 0 }],
      stdin: { field: 'source', encoding: 'json' }
    },
    output: { type: 'json-lines' },
    limits: { timeoutMs: 5000, inputBytes: 1048576, outputBytes: 1048576 }
  };
}

function validSkill(profile: unknown) {
  return {
    schemaVersion: 1 as const,
    profileHash: artifactHash(profile),
    skillMarkdown: [
      '---',
      'name: jq-query-generated',
      'description: Use jq_query_generated for bounded JSON queries.',
      '---',
      '',
      'Call `jq_query_generated` only for available JSON input.'
    ].join('\n')
  };
}

test('requires an explicit decision for every CLI capability', async () => {
  const { ir } = await fixture();
  const incomplete = validProfile(artifactHash(ir));
  incomplete.capabilityDecisions.pop();

  assert.throws(
    () => parseToolProfile(incomplete, ir),
    /Missing decision for option end-options/
  );
});

test('rejects denied capabilities and unknown fields in execution bindings', async () => {
  const { ir } = await fixture();
  const denied = validProfile(artifactHash(ir));
  denied.capabilityDecisions[2]!.disposition = 'deny';
  assert.throws(
    () => parseToolProfile(denied, ir),
    /Fixed option compact-output is not allowed/
  );

  const arbitraryCommand = {
    ...validProfile(artifactHash(ir)),
    bindings: { ...validProfile(artifactHash(ir)).bindings, shellCommand: 'jq "$FILTER"' }
  };
  assert.throws(() => parseToolProfile(arbitraryCommand, ir), /Unrecognized key/);
});

test('rejects duplicate bindings and exposed fields that execution would ignore', async () => {
  const { ir } = await fixture();
  const duplicateOption = validProfile(artifactHash(ir));
  duplicateOption.bindings.fixedOptions.push('compact-output');
  assert.throws(() => parseToolProfile(duplicateOption, ir), /Fixed option compact-output is duplicated/);

  const ignoredField = validProfile(artifactHash(ir));
  ignoredField.inputFields.push({
    name: 'ignored', description: 'Would never reach the CLI.', required: true,
    shape: { type: 'string', minLength: 1, maxUtf8Bytes: 32 }
  });
  assert.throws(() => parseToolProfile(ignoredField, ir), /Input field ignored has no execution binding/);
});

test('materializes a deterministic schema and declarative execution spec', async () => {
  const { ir } = await fixture();
  const profile = parseToolProfile(validProfile(artifactHash(ir)), ir);
  const first = materializeToolBundle(ir, profile);
  const second = materializeToolBundle(ir, profile);

  assert.deepEqual(first, second);
  assert.deepEqual(first.inputSchema.required, ['filter', 'source']);
  assert.equal(first.inputSchema.additionalProperties, false);
  const sourceSchema = first.inputSchema.properties.source;
  const filterSchema = first.inputSchema.properties.filter;
  assert.ok(sourceSchema);
  assert.ok(filterSchema);
  assert.deepEqual(sourceSchema.discriminator, { propertyName: 'type' });
  assert.equal(filterSchema['x-maxUtf8Bytes'], 4096);
  assert.equal(filterSchema.maxLength, undefined);
  const sourceVariants = sourceSchema.oneOf as Array<{
    properties: { data?: Record<string, unknown>; path?: Record<string, unknown> };
  }>;
  assert.deepEqual(sourceVariants[0]?.properties.data?.type, [
    'object', 'array', 'string', 'number', 'boolean', 'null'
  ]);
  assert.equal(sourceVariants[1]?.properties.path?.maxLength, 4096);
  assert.equal(sourceVariants[1]?.properties.path?.['x-maxUtf8Bytes'], 4096);
  assert.equal(typeof sourceVariants[1]?.properties.path?.pattern, 'string');
  assert.deepEqual(first.outputSchema.discriminator, { propertyName: 'ok' });
  assert.equal(Array.isArray(first.outputSchema.oneOf), true);
  assert.match(JSON.stringify(first.outputSchema), /JQ_SYNTAX_ERROR/);
  assert.match(JSON.stringify(first.outputSchema), /JQ_RUNTIME_ERROR/);
  assert.deepEqual(first.execution.fixedArgv, ['--compact-output', '--']);
  assert.deepEqual(first.execution.hardening, { isolatedModuleSearch: true });
  assert.equal(first.execution.executable, undefined);
  assert.equal(first.execution.shell, false);
});

test('binds approval to artifacts, independent reviews, and adjudication', async () => {
  const { evidence, ir } = await fixture();
  const profile = parseToolProfile(validProfile(artifactHash(ir)), ir);
  const skill = validSkill(profile);
  const hashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
  const reviewSet = createReviewSet(REVIEW_ROLES.map(role => parseAgentReview({
    schemaVersion: 2,
    role,
    artifactHashes: hashes,
    verdict: 'pass',
    summary: `${role} passed.`,
    findings: []
  }, role, hashes)), hashes, deterministicChecks);
  const adjudication = parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviewSet.deterministicChecksHash,
    reviewHashes: reviewSet.reviewHashes,
    verdict: 'pass',
    summary: 'All reviews passed.',
    decisions: [],
    requiredChanges: []
  }, reviewSet);
  const approval = createApprovalRecord({
    evidence,
    ir,
    profile,
    skill,
    implementation,
    reviewSet,
    adjudication,
    approvedAt: new Date('2026-08-14T01:00:00.000Z')
  });

  assert.equal(verifyApprovalRecord(
    approval, evidence, ir, profile, skill, implementation, reviewSet, adjudication
  ), true);
  assert.equal(verifyApprovalRecord(
    approval,
    { ...evidence, cli: { ...evidence.cli, executable: '/different/jq' } },
    ir,
    profile,
    skill,
    implementation,
    reviewSet,
    adjudication
  ), false);
  assert.equal(verifyApprovalRecord(
    approval,
    evidence,
    ir,
    { ...profile, tool: { ...profile.tool, description: 'Changed.' } },
    skill,
    implementation,
    reviewSet,
    adjudication
  ), false);

  const revisedReviewSet = createReviewSet(REVIEW_ROLES.map(role => parseAgentReview({
    schemaVersion: 2,
    role,
    artifactHashes: hashes,
    verdict: role === 'mcp-agent' ? 'revise' : 'pass',
    summary: `${role} review.`,
    findings: role === 'mcp-agent' ? [{
      id: 'mcp-agent-001',
      severity: 'medium',
      category: 'contract',
      artifact: 'profile',
      path: 'profile.tool.description',
      deterministicCheckId: null,
      evidence: 'The public result is underspecified.',
      explanation: 'The Agent cannot reliably interpret the result.',
      recommendation: 'Define the structured result envelope.'
    }] : []
  }, role, hashes)), hashes, deterministicChecks);
  const revisedAdjudication = parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: revisedReviewSet.deterministicChecksHash,
    reviewHashes: revisedReviewSet.reviewHashes,
    verdict: 'revise',
    summary: 'The result contract needs revision.',
    decisions: [{
      findingId: 'mcp-agent-001',
      disposition: 'accept',
      reason: 'The mismatch is present in the supplied profile.'
    }],
    requiredChanges: ['Define the structured result envelope.']
  }, revisedReviewSet);
  assert.throws(() => createApprovalRecord({
    evidence,
    ir,
    profile,
    skill,
    implementation,
    reviewSet: revisedReviewSet,
    adjudication: revisedAdjudication
  }), /review gate did not pass/);
});

test('renders evidence and profile decisions into a readable review report', async () => {
  const { evidence, ir } = await fixture();
  const profile = parseToolProfile(validProfile(artifactHash(ir)), ir);
  const report = renderProfileReview(evidence, ir, profile);

  assert.match(report, /# jq MCP 生成审阅报告/);
  assert.match(report, /## IR 抽取结果/);
  assert.match(report, /推断类型/);
  assert.match(report, /`boolean`/);
  assert.match(report, /未知/);
  assert.match(report, /`--compact-output`/);
  assert.match(report, /允许/);
  assert.match(report, /帮助文本第 3 行/);
  assert.match(report, /compact output/);
  assert.match(report, /jq_query_generated/);
});

test('renders independent findings, adjudication, and the deterministic gate', async () => {
  const { evidence, ir } = await fixture();
  const profile = parseToolProfile(validProfile(artifactHash(ir)), ir);
  const skill = validSkill(profile);
  const hashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
  const reviewSet = createReviewSet(REVIEW_ROLES.map(role => parseAgentReview({
    schemaVersion: 2,
    role,
    artifactHashes: hashes,
    verdict: role === 'mcp-agent' ? 'revise' : 'pass',
    summary: `${role} summary.`,
    findings: role === 'mcp-agent' ? [{
      id: 'mcp-agent-001',
      severity: 'medium',
      category: 'output-contract',
      artifact: 'profile',
      path: 'profile.output.type',
      deterministicCheckId: null,
      evidence: 'The profile names JSON Lines.',
      explanation: 'The MCP result needs a structured envelope.',
      recommendation: 'Separate stdout encoding from the public result schema.'
    }] : []
  }, role, hashes)), hashes, deterministicChecks);
  const adjudication = parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviewSet.deterministicChecksHash,
    reviewHashes: reviewSet.reviewHashes,
    verdict: 'revise',
    summary: 'The output contract needs revision.',
    decisions: [{
      findingId: 'mcp-agent-001',
      disposition: 'accept',
      reason: 'The two contracts are distinct.'
    }],
    requiredChanges: ['Define the public MCP output envelope.']
  }, reviewSet);

  const report = renderMultiAgentReview(evidence, ir, profile, reviewSet, adjudication);
  assert.match(report, /## 多智能体独立审阅/);
  assert.match(report, /MCP 与 Agent 可用性/);
  assert.match(report, /mcp-agent-001/);
  assert.match(report, /## 独立裁决/);
  assert.match(report, /确定性契约检查/);
  assert.match(report, /门禁未通过/);
});
