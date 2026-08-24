import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelTurnClient, ModelTurnRequest, ModelUsage } from '../../src/agent/model-client.js';
import { collectCliEvidence } from '../../src/generation/collector.js';
import { createDeterministicReviewChecks } from '../../src/generation/deterministic-review.js';
import {
  adjudicateGenerationReviews,
  extractCliIr,
  generateSkillDraft,
  GenerationStageOutputError,
  parseSkillDraft,
  proposeToolProfile,
  recoverCliIrFromFailure,
  reviewGenerationArtifacts
} from '../../src/generation/generator.js';
import { artifactHash } from '../../src/generation/hash.js';
import { materializeToolBundle } from '../../src/generation/materializer.js';
import { parseToolProfile } from '../../src/generation/profile.js';
import {
  REVIEW_ROLES,
  createArtifactHashes,
  createReviewSet
} from '../../src/generation/review-protocol.js';
import { parseCliIr } from '../../src/generation/schema.js';

const usage: ModelUsage = {
  inputTokens: 100,
  cachedInputTokens: 20,
  outputTokens: 30,
  reasoningOutputTokens: 0,
  totalTokens: 130
};

const implementation = {
  schemaVersion: 1 as const,
  files: [
    { path: 'src/generation/executor.ts', sha256: 'a'.repeat(64), content: 'EXECUTOR_CONTEXT' },
    { path: 'src/generation/materializer.ts', sha256: 'b'.repeat(64), content: 'MATERIALIZER_CONTEXT' },
    { path: 'src/agent/mcp-tool-bridge.ts', sha256: 'c'.repeat(64), content: 'MCP_BRIDGE_CONTEXT' }
  ]
};

async function fixture() {
  const evidence = await collectCliEvidence({
    cliName: 'jq', executable: 'jq', collectedAt: new Date('2026-08-14T00:00:00.000Z'),
    runCommand: async (_executable, args) => args[0] === '--version'
      ? { stdout: 'jq-1.8.2\n', stderr: '', exitCode: 0 }
      : {
        stdout: [
          'Usage: jq [options] <jq filter>',
          '  -c, --compact-output  compact output;',
          '  --                      terminates argument processing;'
        ].join('\n'),
        stderr: '', exitCode: 0
      }
  });
  const irValue = {
    schemaVersion: 1,
    cliName: 'jq',
    version: '1.8.2',
    evidenceHash: evidence.evidenceHash,
    summary: 'Process JSON input with filters.',
    usageForms: [{
      text: 'jq [options] <jq filter>',
      evidence: [{ sourceId: 'help', startLine: 1, endLine: 1 }]
    }],
    positionals: [{
      id: 'filter', name: 'jq filter', cardinality: 'one', inferredType: 'string',
      confidence: 'high', uncertainty: null,
      evidence: [{ sourceId: 'help', startLine: 1, endLine: 1 }]
    }],
    options: [
      {
        id: 'compact-output', names: ['-c', '--compact-output'], takesValue: false,
        valueName: null, inferredType: 'boolean', repeatable: 'unknown',
        description: 'Compact output.', confidence: 'high', uncertainty: null,
        constraints: [], evidence: [{ sourceId: 'help', startLine: 2, endLine: 2 }]
      },
      {
        id: 'end-options', names: ['--'], takesValue: false,
        valueName: null, inferredType: 'boolean', repeatable: 'no',
        description: 'Terminate option processing.', confidence: 'high', uncertainty: null,
        constraints: [], evidence: [{ sourceId: 'help', startLine: 3, endLine: 3 }]
      }
    ]
  };
  const ir = parseCliIr(irValue, evidence);
  const profileValue = {
    schemaVersion: 1,
    cliName: 'jq',
    irHash: artifactHash(ir),
    tool: { name: 'jq_query_generated', description: 'Run a bounded jq query.' },
    capabilityDecisions: [
      { kind: 'positional', capabilityId: 'filter', disposition: 'allow', risk: 'medium', reason: 'Core query.' },
      { kind: 'option', capabilityId: 'compact-output', disposition: 'allow', risk: 'low', reason: 'Parseable output.' },
      { kind: 'option', capabilityId: 'end-options', disposition: 'allow', risk: 'low', reason: 'Safe argv boundary.' }
    ],
    inputFields: [
      { name: 'filter', description: 'jq filter.', required: true, shape: { type: 'string', minLength: 1, maxUtf8Bytes: 4096 } },
      { name: 'source', description: 'JSON source.', required: true, shape: { type: 'json-source', allowInline: true, allowFile: true } }
    ],
    bindings: {
      fixedOptions: ['compact-output'], endOfOptionsCapabilityId: 'end-options',
      argv: [{ field: 'filter', capabilityId: 'filter', position: 0 }],
      stdin: { field: 'source', encoding: 'json' }
    },
    output: { type: 'json-lines' },
    limits: { timeoutMs: 5000, inputBytes: 1048576, outputBytes: 1048576 }
  };
  const profile = parseToolProfile(profileValue, ir);
  return { evidence, irValue, ir, profileValue, profile };
}

function clientReturning(finalText: string, requests: ModelTurnRequest[]): ModelTurnClient {
  return {
    async createTurn(request) {
      requests.push(request);
      return {
        historyItems: [{ type: 'message', role: 'assistant', content: finalText }],
        functionCalls: [], finalText, usage
      };
    }
  };
}

function skillFor(profile: Awaited<ReturnType<typeof fixture>>['profile']) {
  return {
    schemaVersion: 1 as const,
    profileHash: artifactHash(profile),
    skillMarkdown: [
      '---',
      'name: jq-query-generated',
      'description: Use jq_query_generated for deterministic JSON queries.',
      '---',
      '',
      '# jq Query Generated',
      '',
      'Call `jq_query_generated` only for available JSON input.'
    ].join('\n')
  };
}

test('extracts CLI IR in one request with numbered immutable evidence', async () => {
  const { evidence, irValue } = await fixture();
  const requests: ModelTurnRequest[] = [];
  const result = await extractCliIr({ evidence, client: clientReturning(JSON.stringify(irValue), requests) });

  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]?.tools, []);
  assert.match(requests[0]?.instructions ?? '', /cardinality is one\|optional\|zero-or-more\|one-or-more/);
  assert.match(requests[0]?.instructions ?? '', /constraint kind is implies\|conflicts\|range\|other/);
  assert.match(requests[0]?.instructions ?? '', /\$ARGS\.named\[\]/);
  assert.match(requests[0]?.instructions ?? '', /multiple whitespace-separated operands/);
  assert.match(requests[0]?.history[0]?.type === 'message' ? requests[0].history[0].content : '', /L1: Usage/);
  assert.equal(result.artifact.options.length, 2);
  assert.deepEqual(result.usage, usage);
  assert.match(result.promptHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(recoverCliIrFromFailure({
    model: 'deepseek-v4-flash',
    promptHash: result.promptHash,
    usage: result.usage,
    rawOutput: JSON.stringify(irValue)
  }, evidence)?.artifact, result.artifact);
  assert.equal(recoverCliIrFromFailure({
    model: 'deepseek-v4-flash',
    promptHash: '0'.repeat(64),
    usage: result.usage,
    rawOutput: JSON.stringify(irValue)
  }, evidence), undefined);
});

test('does not retry malformed model JSON', async () => {
  const { evidence } = await fixture();
  const requests: ModelTurnRequest[] = [];

  await assert.rejects(
    extractCliIr({ evidence, client: clientReturning('```json\n{}\n```', requests) }),
    (error: unknown) => error instanceof GenerationStageOutputError
      && error.message === 'Generation stage returned invalid JSON.'
      && error.rawOutput.startsWith('```json')
      && error.usage.totalTokens === 130
  );
  assert.equal(requests.length, 1);
});

test('proposes and validates a complete ToolProfile in one request', async () => {
  const { ir, profileValue } = await fixture();
  const requests: ModelTurnRequest[] = [];
  const result = await proposeToolProfile({ ir, client: clientReturning(JSON.stringify(profileValue), requests) });

  assert.equal(requests.length, 1);
  assert.match(requests[0]?.instructions ?? '', /risk is low\|medium\|high/);
  assert.match(requests[0]?.instructions ?? '', /"shape":\{"type":"string"/);
  assert.match(requests[0]?.instructions ?? '', /fixedOptions is an array of capability-id strings/);
  assert.match(requests[0]?.instructions ?? '', /intentionally different representation layers/);
  assert.match(requests[0]?.instructions ?? '', /argv entries use exactly field, capabilityId, and position/);
  assert.equal(result.artifact.tool.name, 'jq_query_generated');
  assert.equal(result.artifact.capabilityDecisions.length, 3);
});

test('runs independent role prompts and a hash-bound adjudication', async () => {
  const { evidence, ir, profile } = await fixture();
  const skill = skillFor(profile);
  const hashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
  const deterministicChecks = createDeterministicReviewChecks(materializeToolBundle(ir, profile));
  const requests: ModelTurnRequest[] = [];
  const reviews = [];
  for (const role of REVIEW_ROLES) {
    const result = await reviewGenerationArtifacts({
      role,
      evidence,
      ir,
      profile,
      skill,
      implementation,
      deterministicChecks,
      client: clientReturning(JSON.stringify({
        schemaVersion: 2,
        role,
        artifactHashes: hashes,
        summary: `${role} found no blocking issue.`,
        findings: []
      }), requests)
    });
    reviews.push(result.artifact);
  }
  const reviewSet = createReviewSet(reviews, hashes, deterministicChecks);
  const adjudication = await adjudicateGenerationReviews({
    evidence,
    ir,
    profile,
    skill,
    implementation,
    reviewSet,
    client: clientReturning(JSON.stringify({
      schemaVersion: 2,
      artifactHashes: hashes,
      deterministicChecksHash: reviewSet.deterministicChecksHash,
      reviewHashes: reviewSet.reviewHashes,
      summary: 'The independent reviews found no blocking issue.',
      decisions: [],
      requiredChanges: []
    }), requests)
  });

  assert.equal(requests.length, 4);
  assert.match(requests[0]?.instructions ?? '', /evidence and IR fidelity/);
  assert.match(requests[0]?.instructions ?? '', /Do not return artifact or verdict/);
  assert.match(requests[1]?.instructions ?? '', /defensive execution-boundary quality/);
  assert.match(requests[2]?.instructions ?? '', /MCP and Agent usability/);
  assert.match(requests[3]?.instructions ?? '', /Do not decide by majority vote/);
  assert.match(requests[3]?.instructions ?? '', /Do not return verdict/);
  assert.deepEqual(requests[0]?.outputSchema, { type: 'object' });
  const reviewContents = requests.slice(0, 3).map(request => (
    request.history[0]?.type === 'message' ? request.history[0].content : ''
  ));
  assert.doesNotMatch(reviewContents[0] ?? '', /EXECUTOR_CONTEXT|MCP_BRIDGE_CONTEXT/);
  assert.match(reviewContents[1] ?? '', /EXECUTOR_CONTEXT/);
  assert.doesNotMatch(reviewContents[1] ?? '', /MCP_BRIDGE_CONTEXT/);
  assert.match(reviewContents[2] ?? '', /MCP_BRIDGE_CONTEXT/);
  assert.match(reviewContents[2] ?? '', /VALIDATED SKILL DRAFT/);
  assert.match(reviewContents[2] ?? '', /DETERMINISTIC CONTRACT CHECKS/);
  assert.equal(adjudication.artifact.verdict, 'pass');
});

test('generates and validates a bounded Skill draft before final review', async () => {
  const { ir, profile } = await fixture();
  const requests: ModelTurnRequest[] = [];
  const client = clientReturning(JSON.stringify(skillFor(profile)), requests);

  const result = await generateSkillDraft({ ir, profile, client });
  assert.equal(requests.length, 1);
  assert.match(result.artifact.skillMarkdown, /jq_query_generated/);
  assert.match(requests[0]?.instructions ?? '', /INVALID_OUTPUT and INTERNAL_ERROR are non-actionable/);
  assert.match(requests[0]?.instructions ?? '', /JQ_SYNTAX_ERROR/);
  assert.match(requests[0]?.instructions ?? '', /JQ_RUNTIME_ERROR/);
  assert.match(requests[0]?.instructions ?? '', /CLI_EXIT is reserved for future non-jq profiles/);
  assert.match(requests[0]?.instructions ?? '', /generated or both tool mode/);
  assert.throws(
    () => parseSkillDraft({ ...result.artifact, profileHash: '0'.repeat(64) }, profile),
    /Skill profileHash does not match the approved profile/
  );
  assert.doesNotThrow(() => parseSkillDraft({
    ...result.artifact,
    skillMarkdown: result.artifact.skillMarkdown.replaceAll('`jq_query_generated`', 'jq_query_generated')
  }, profile));
});
