import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { ModelTurnClient, ModelTurnRequest, ModelUsage } from '../../src/agent/model-client.js';
import { loadApprovedGeneratedBundle } from '../../src/generation/approved-bundle.js';
import { collectCliEvidence } from '../../src/generation/collector.js';
import { createDeterministicReviewChecks } from '../../src/generation/deterministic-review.js';
import { artifactHash } from '../../src/generation/hash.js';
import { runGenerationCommand } from '../../src/generation/main.js';
import { materializeToolBundle } from '../../src/generation/materializer.js';
import { parseToolProfile } from '../../src/generation/profile.js';
import {
  REVIEW_ROLES,
  createArtifactHashes,
  createReviewSet,
  parseAgentReviewDraft
} from '../../src/generation/review-protocol.js';
import {
  generationArtifactPath,
  readGenerationJson,
  writeGenerationJson
} from '../../src/generation/storage.js';
import { parseCliIr } from '../../src/generation/schema.js';

const usage: ModelUsage = {
  inputTokens: 10, cachedInputTokens: 2, outputTokens: 5,
  reasoningOutputTokens: 0, totalTokens: 15
};

test('runs the staged jq pipeline through review, approval, Skill, and verification', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'generation-main-'));
  t.after(() => rm(root, { recursive: true, force: true }));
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
  const ir = {
    schemaVersion: 1,
    cliName: 'jq', version: '1.8.2', evidenceHash: evidence.evidenceHash,
    summary: 'Process JSON input with filters.',
    usageForms: [{ text: 'jq [options] <jq filter>', evidence: [{ sourceId: 'help', startLine: 1, endLine: 1 }] }],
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
        id: 'end-options', names: ['--'], takesValue: false, valueName: null,
        inferredType: 'boolean', repeatable: 'no', description: 'End options.',
        confidence: 'high', uncertainty: null, constraints: [],
        evidence: [{ sourceId: 'help', startLine: 3, endLine: 3 }]
      }
    ]
  };
  const profile = {
    schemaVersion: 1,
    cliName: 'jq', irHash: artifactHash(ir),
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
  const skill = {
    schemaVersion: 1,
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
  const implementation = { schemaVersion: 1 as const, files: [] };
  const hashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
  const parsedIr = parseCliIr(ir, evidence);
  const parsedProfile = parseToolProfile(profile, parsedIr);
  const deterministicChecks = createDeterministicReviewChecks(
    materializeToolBundle(parsedIr, parsedProfile)
  );
  const reviewDrafts = REVIEW_ROLES.map(role => ({
    schemaVersion: 2,
    role,
    artifactHashes: hashes,
    summary: `${role} found no blocking issue.`,
    findings: []
  }));
  const reviews = reviewDrafts.map(draft => parseAgentReviewDraft(draft, draft.role, hashes));
  const reviewSet = createReviewSet(reviews, hashes, deterministicChecks);
  const adjudication = {
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviewSet.deterministicChecksHash,
    reviewHashes: reviewSet.reviewHashes,
    summary: 'All independent reviews passed.',
    decisions: [],
    requiredChanges: []
  };
  const requests: ModelTurnRequest[] = [];
  const client: ModelTurnClient = {
    async createTurn(request) {
      requests.push(request);
      const instructions = request.instructions;
      const content = request.history[0]?.type === 'message' ? request.history[0].content : '';
      const value = instructions.includes('complete evidence-backed CLI')
        ? ir
        : instructions.includes('narrow, read-only MCP ToolProfile')
          ? profile
          : instructions.includes('adjudicate three independent reviews')
            ? adjudication
            : instructions.includes('concise Agent Skill')
              ? skill
              : reviewDrafts.find(review => content.includes(`Review role: ${review.role}`));
      assert.ok(value);
      const finalText = JSON.stringify(value);
      return {
        historyItems: [{ type: 'message', role: 'assistant', content: finalText }],
        functionCalls: [], finalText, usage
      };
    }
  };
  let keyReads = 0;
  const options = {
    repositoryRoot: root,
    collectEvidence: async () => evidence,
    loadApiKey: async () => { keyReads += 1; return 'private-key'; },
    createClient: (_key: string) => client,
    collectImplementation: async () => implementation,
    now: () => new Date('2026-08-14T01:00:00.000Z')
  };

  await runGenerationCommand(['collect'], options);
  await runGenerationCommand(['extract'], options);
  await runGenerationCommand(['propose'], options);
  await runGenerationCommand(['skill'], options);
  const review = await runGenerationCommand(['review'], options);
  assert.equal(keyReads, 4);
  assert.equal(requests.length, 7);
  assert.equal(review.command, 'review');
  assert.equal(review.status, 'approved');
  assert.equal(review.usage?.totalTokens, 60);
  assert.match(await readFile(generationArtifactPath(root, 'review.md'), 'utf8'), /多智能体独立审阅/);
  const checkRecord = await readGenerationJson(root, 'deterministic-checks.json') as {
    checks: Array<{ passed: boolean }>;
  };
  assert.equal(checkRecord.checks.length, 5);
  assert.equal(checkRecord.checks.every(check => check.passed), true);

  const cachedReview = await runGenerationCommand(['review'], options);
  assert.equal(cachedReview.status, 'approved');
  assert.equal(cachedReview.usage?.totalTokens, 0);
  assert.equal(keyReads, 4);
  assert.equal(requests.length, 7);

  await runGenerationCommand(['materialize'], options);
  const verification = await runGenerationCommand(['verify'], options);

  assert.equal(keyReads, 4);
  assert.equal(requests.length, 7);
  assert.equal(verification.status, 'verified');
  const verificationRecord = await readGenerationJson(root, 'verification.json') as {
    schemaVersion: number;
    checks: unknown[];
    implementationHash: string;
    reviewSetHash: string;
    adjudicationHash: string;
    approvalHash: string;
    skillHash: string;
    deterministicChecksHash: string;
  };
  assert.equal(verificationRecord.schemaVersion, 3);
  assert.equal(verificationRecord.checks.length, 2);
  for (const hash of [
    verificationRecord.implementationHash,
    verificationRecord.reviewSetHash,
    verificationRecord.adjudicationHash,
    verificationRecord.approvalHash,
    verificationRecord.skillHash,
    verificationRecord.deterministicChecksHash
  ]) assert.match(hash, /^[a-f0-9]{64}$/);

  const approvedBundle = await loadApprovedGeneratedBundle(root, {
    collectImplementation: async () => implementation
  });
  assert.deepEqual(approvedBundle, materializeToolBundle(parsedIr, parsedProfile));

  const approval = await readGenerationJson(root, 'approval.json') as Record<string, unknown>;
  await writeGenerationJson(root, 'approval.json', { ...approval, evidenceHash: '0'.repeat(64) });
  await assert.rejects(
    loadApprovedGeneratedBundle(root, { collectImplementation: async () => implementation }),
    /valid approved generated bundle/
  );
  await writeGenerationJson(root, 'approval.json', approval);

  const storedVerification = await readGenerationJson(root, 'verification.json') as Record<string, unknown>;
  await writeGenerationJson(root, 'verification.json', {
    ...storedVerification,
    reviewSetHash: '0'.repeat(64)
  });
  await assert.rejects(
    loadApprovedGeneratedBundle(root, { collectImplementation: async () => implementation }),
    /valid approved generated bundle/
  );
  await writeGenerationJson(root, 'verification.json', storedVerification);

  const staleReview = await readGenerationJson(root, 'evidence-ir-review.json') as {
    artifactHashes: Record<string, string>;
  };
  await writeGenerationJson(root, 'evidence-ir-review.json', {
    ...staleReview,
    artifactHashes: { ...staleReview.artifactHashes, implementationHash: '0'.repeat(64) }
  });
  const providerFailure = Object.assign(new Error('sensitive provider message'), {
    name: 'APIError',
    status: 429,
    error: { code: 'rate_limit_exceeded' }
  });
  await assert.rejects(runGenerationCommand(['review'], {
    ...options,
    createClient: () => ({
      async createTurn() {
        throw providerFailure;
      }
    })
  }), error => error === providerFailure);
  const failureRecord = await readGenerationJson(root, 'evidence-ir-review-failure.json') as {
    reason: string;
    usage?: unknown;
  };
  assert.equal(
    failureRecord.reason,
    'Generation stage request failed: APIError:HTTP_429:rate_limit_exceeded.'
  );
  assert.equal(failureRecord.usage, undefined);
});

test('rejects unknown commands before reading credentials', async () => {
  let keyRead = false;
  await assert.rejects(runGenerationCommand(['unknown'], {
    repositoryRoot: process.cwd(),
    loadApiKey: async () => { keyRead = true; return 'key'; }
  }), /Expected one generation command/);
  assert.equal(keyRead, false);
});
