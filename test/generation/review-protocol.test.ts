import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVIEW_ROLES,
  createArtifactHashes,
  createReviewSet,
  evaluateReviewGate,
  parseAdjudication,
  parseAdjudicationDraft,
  parseAgentReview,
  parseAgentReviewDraft,
  parseReviewSet,
  recoverAgentReviewFromFailure
} from '../../src/generation/review-protocol.js';

const artifacts = {
  evidence: { evidenceHash: 'a'.repeat(64) },
  ir: { schemaVersion: 1, value: 'ir' },
  profile: { schemaVersion: 1, value: 'profile' },
  skill: { schemaVersion: 1, value: 'skill' },
  implementation: { schemaVersion: 1, files: [] }
};

const hashes = createArtifactHashes(artifacts);
const deterministicChecks = [
  { id: 'argv-boundary' as const, passed: true, evidence: 'argv ordered' },
  { id: 'single-chunk-output-budget' as const, passed: true, evidence: 'overflow rejected' },
  { id: 'inline-json-schema' as const, passed: true, evidence: 'six JSON types' },
  { id: 'file-source-schema' as const, passed: true, evidence: 'bounded relative path' },
  { id: 'public-output-envelope' as const, passed: true, evidence: 'two envelope variants' }
];

function review(
  role: typeof REVIEW_ROLES[number],
  findings: unknown[] = []
) {
  const highestSeverity = findings.some(finding => (
    (finding as { severity?: string }).severity === 'high'
    || (finding as { severity?: string }).severity === 'critical'
  ))
    ? 'block'
    : findings.some(finding => (finding as { severity?: string }).severity === 'medium')
      ? 'revise'
      : 'pass';
  return parseAgentReview({
    schemaVersion: 2,
    role,
    artifactHashes: hashes,
    verdict: highestSeverity,
    summary: `${role} review`,
    findings
  }, role, hashes);
}

function finding(id: string, severity: 'low' | 'medium' | 'high' | 'critical') {
  return {
    id,
    severity,
    category: 'contract',
    artifact: 'profile',
    path: 'profile.tool.description',
    deterministicCheckId: null,
    evidence: 'The description promises a raw JSON Lines response.',
    explanation: 'The MCP adapter returns a structured values envelope.',
    recommendation: 'Describe the MCP response envelope precisely.'
  };
}

test('requires one hash-bound review from every independent role', () => {
  const reviews = REVIEW_ROLES.map(role => review(role));
  const set = createReviewSet(reviews, hashes, deterministicChecks);

  assert.deepEqual(set.reviews.map(item => item.role), REVIEW_ROLES);
  assert.throws(
    () => createReviewSet(reviews.slice(0, 2), hashes, deterministicChecks),
    /exactly one review from each role/
  );
  assert.throws(
    () => parseAgentReview({
      ...reviews[0], artifactHashes: { ...hashes, profileHash: 'b'.repeat(64) }
    }, REVIEW_ROLES[0], hashes),
    /artifact hashes do not match/
  );
  assert.throws(() => parseReviewSet({
    ...set,
    reviewHashes: { ...set.reviewHashes, 'mcp-agent': '0'.repeat(64) }
  }, hashes), /Persisted review set hashes do not match/);
});

test('strictly recovers persisted and simplified hash-bound reviews', () => {
  const priorReview = {
    ...review('mcp-agent'),
    summary: 'x'.repeat(1_600)
  };
  assert.deepEqual(recoverAgentReviewFromFailure(
    { rawOutput: JSON.stringify(priorReview), reason: 'Prior local validation failed.' },
    'mcp-agent',
    hashes
  ), priorReview);

  const draft = {
    schemaVersion: 2,
    role: 'security-execution',
    artifactHashes: hashes,
    summary: 'The execution contract is unsafe.',
    findings: [{
      id: 'security-execution-001', severity: 'high', category: 'contract',
      path: 'executor.argv', deterministicCheckId: null,
      evidence: 'The option boundary is missing.',
      explanation: 'A filter could be parsed as an option.',
      recommendation: 'Insert the standalone marker.'
    }]
  };
  const recovered = recoverAgentReviewFromFailure(
    { rawOutput: JSON.stringify(draft) }, 'security-execution', hashes
  );
  assert.equal(recovered?.verdict, 'block');
  assert.equal(recovered?.findings[0]?.artifact, 'executor');

  assert.equal(recoverAgentReviewFromFailure(
    { rawOutput: JSON.stringify({ ...priorReview, role: 'security-execution' }) },
    'mcp-agent',
    hashes
  ), undefined);
  assert.equal(recoverAgentReviewFromFailure(
    { rawOutput: '{not-json' }, 'mcp-agent', hashes
  ), undefined);
});

test('derives artifact and verdict from the simplified reviewer draft', () => {
  const parsed = parseAgentReviewDraft({
    schemaVersion: 2,
    role: 'mcp-agent',
    artifactHashes: hashes,
    verdict: 'pass',
    summary: 'The public schema needs revision.',
    findings: [{
      id: 'mcp-agent-001', severity: 'medium', category: 'schema',
      artifact: 'skill', path: 'materializer.inputSchema', deterministicCheckId: null,
      evidence: 'The generated field is ambiguous.',
      explanation: 'The model cannot discover the accepted values.',
      recommendation: 'Declare the accepted JSON types.'
    }]
  }, 'mcp-agent', hashes);

  assert.equal(parsed.verdict, 'revise');
  assert.equal(parsed.findings[0]?.artifact, 'materializer');
});

test('normalizes the model-visible bundle path to the canonical materializer path', () => {
  const parsed = parseAgentReviewDraft({
    schemaVersion: 2,
    role: 'mcp-agent',
    artifactHashes: hashes,
    summary: 'The generated bundle has one documentation issue.',
    findings: [{
      id: 'mcp-agent-001', severity: 'low', category: 'schema',
      path: 'bundle.outputSchema', deterministicCheckId: null,
      evidence: 'The values item schema has no description.',
      explanation: 'Clients cannot discover that each item may be any JSON value.',
      recommendation: 'Describe the values item schema.'
    }]
  }, 'mcp-agent', hashes);

  assert.equal(parsed.findings[0]?.path, 'materializer.outputSchema');
  assert.equal(parsed.findings[0]?.artifact, 'materializer');
});

test('normalizes a source-resolver file path to the canonical MCP artifact path', () => {
  const parsed = parseAgentReviewDraft({
    schemaVersion: 2,
    role: 'security-execution',
    artifactHashes: hashes,
    summary: 'The source resolver remains inside the MCP execution boundary.',
    findings: [{
      id: 'security-execution-001', severity: 'low', category: 'path',
      path: 'source-resolver.resolveSource', deterministicCheckId: null,
      evidence: 'The implementation snapshot labels the file source-resolver.ts.',
      explanation: 'The natural file label needs its canonical persisted prefix.',
      recommendation: 'Persist the canonical MCP path.'
    }]
  }, 'security-execution', hashes);

  assert.equal(parsed.findings[0]?.path, 'mcp.source-resolver.resolveSource');
  assert.equal(parsed.findings[0]?.artifact, 'mcp');
});

test('requires the adjudicator to resolve every finding exactly once', () => {
  const reviews = createReviewSet([
    review('evidence-ir', [finding('evidence-ir-001', 'low')]),
    review('security-execution'),
    review('mcp-agent')
  ], hashes, deterministicChecks);

  assert.throws(() => parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviews.deterministicChecksHash,
    reviewHashes: reviews.reviewHashes,
    verdict: 'pass',
    summary: 'No blocking issue.',
    decisions: [],
    requiredChanges: []
  }, reviews), /resolve every finding exactly once/);
});

test('derives adjudication verdict and ignores a model-supplied verdict', () => {
  const reviews = createReviewSet([
    review('evidence-ir'),
    review('security-execution'),
    review('mcp-agent', [finding('mcp-agent-001', 'medium')])
  ], hashes, deterministicChecks);
  const adjudication = parseAdjudicationDraft({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviews.deterministicChecksHash,
    reviewHashes: reviews.reviewHashes,
    verdict: 'pass',
    summary: 'The public contract needs correction.',
    decisions: [{
      findingId: 'mcp-agent-001', disposition: 'accept', reason: 'The mismatch is present.'
    }],
    requiredChanges: ['Correct the generated tool description.']
  }, reviews);

  assert.equal(adjudication.verdict, 'revise');
});

test('refuses to build a review set with a failed deterministic check', () => {
  const failedChecks = deterministicChecks.map(check => (
    check.id === 'argv-boundary' ? { ...check, passed: false } : check
  ));
  assert.throws(
    () => createReviewSet(REVIEW_ROLES.map(role => review(role)), hashes, failedChecks),
    /cannot include a failed deterministic check/
  );
});

test('allows a pass only when accepted findings are non-blocking', () => {
  const reviews = createReviewSet([
    review('evidence-ir'),
    review('security-execution'),
    review('mcp-agent', [finding('mcp-agent-001', 'medium')])
  ], hashes, deterministicChecks);
  const revise = parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviews.deterministicChecksHash,
    reviewHashes: reviews.reviewHashes,
    verdict: 'revise',
    summary: 'The public contract needs correction.',
    decisions: [{
      findingId: 'mcp-agent-001',
      disposition: 'accept',
      reason: 'The implementation and description disagree.'
    }],
    requiredChanges: ['Correct the generated tool description.']
  }, reviews);

  assert.deepEqual(evaluateReviewGate(reviews, revise), {
    passed: false,
    verdict: 'revise',
    blockingFindingIds: ['mcp-agent-001']
  });

  const pass = parseAdjudication({
    ...revise,
    verdict: 'pass',
    summary: 'The reported mismatch is not present in the materialized contract.',
    decisions: [{
      findingId: 'mcp-agent-001',
      disposition: 'reject',
      reason: 'The profile description already names the structured envelope.'
    }],
    requiredChanges: []
  }, reviews);
  assert.equal(evaluateReviewGate(reviews, pass).passed, true);
});

test('derives the adjudication verdict from accepted severity', () => {
  const reviews = createReviewSet([
    review('evidence-ir'),
    review('security-execution', [finding('security-execution-001', 'high')]),
    review('mcp-agent')
  ], hashes, deterministicChecks);

  assert.throws(() => parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviews.deterministicChecksHash,
    reviewHashes: reviews.reviewHashes,
    verdict: 'pass',
    summary: 'Incorrectly marked as passing.',
    decisions: [{
      findingId: 'security-execution-001',
      disposition: 'accept',
      reason: 'The boundary can be bypassed.'
    }],
    requiredChanges: []
  }, reviews), /verdict does not match accepted finding severity/);
});

test('rejects acceptance of a finding contradicted by a passed deterministic check', () => {
  const checkedFinding = {
    ...finding('security-execution-001', 'medium'),
    artifact: 'executor' as const,
    path: 'executor.argv',
    deterministicCheckId: 'argv-boundary' as const
  };
  const reviews = createReviewSet([
    review('evidence-ir'),
    review('security-execution', [checkedFinding]),
    review('mcp-agent')
  ], hashes, deterministicChecks);

  assert.throws(() => parseAdjudication({
    schemaVersion: 2,
    artifactHashes: hashes,
    deterministicChecksHash: reviews.deterministicChecksHash,
    reviewHashes: reviews.reviewHashes,
    verdict: 'revise',
    summary: 'The argv boundary is allegedly broken.',
    decisions: [{
      findingId: checkedFinding.id,
      disposition: 'accept',
      reason: 'The reviewer reported an ordering issue.'
    }],
    requiredChanges: ['Change argv ordering.']
  }, reviews), /contradicts passed deterministic check argv-boundary/);
});
