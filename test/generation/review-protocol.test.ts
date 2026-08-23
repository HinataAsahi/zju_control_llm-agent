import assert from 'node:assert/strict';
import test from 'node:test';
import {
  REVIEW_ROLES,
  createArtifactHashes,
  createReviewSet,
  evaluateReviewGate,
  parseAdjudication,
  parseAgentReview,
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
    schemaVersion: 1,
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
    path: '$.tool.description',
    evidence: 'The description promises a raw JSON Lines response.',
    explanation: 'The MCP adapter returns a structured values envelope.',
    recommendation: 'Describe the MCP response envelope precisely.'
  };
}

test('requires one hash-bound review from every independent role', () => {
  const reviews = REVIEW_ROLES.map(role => review(role));
  const set = createReviewSet(reviews, hashes);

  assert.deepEqual(set.reviews.map(item => item.role), REVIEW_ROLES);
  assert.throws(
    () => createReviewSet(reviews.slice(0, 2), hashes),
    /exactly one review from each role/
  );
  assert.throws(
    () => parseAgentReview({ ...reviews[0], artifactHashes: { ...hashes, profileHash: 'b'.repeat(64) } }, REVIEW_ROLES[0], hashes),
    /artifact hashes do not match/
  );
  assert.throws(() => parseReviewSet({
    ...set,
    reviewHashes: { ...set.reviewHashes, 'mcp-agent': '0'.repeat(64) }
  }, hashes), /Persisted review set hashes do not match/);
});

test('strictly recovers a hash-bound review from a prior validation failure', () => {
  const priorReview = {
    ...review('mcp-agent'),
    summary: 'x'.repeat(1_600)
  };

  assert.deepEqual(recoverAgentReviewFromFailure(
    { rawOutput: JSON.stringify(priorReview), reason: 'Prior local validation failed.' },
    'mcp-agent',
    hashes
  ), priorReview);
  assert.equal(recoverAgentReviewFromFailure(
    { rawOutput: JSON.stringify({ ...priorReview, role: 'security-execution' }) },
    'mcp-agent',
    hashes
  ), undefined);
  assert.equal(recoverAgentReviewFromFailure(
    { rawOutput: '{not-json' },
    'mcp-agent',
    hashes
  ), undefined);

  const inconsistentVerdict = {
    ...review('security-execution', [finding('security-execution-001', 'high')]),
    verdict: 'revise'
  };
  assert.equal(recoverAgentReviewFromFailure(
    { rawOutput: JSON.stringify(inconsistentVerdict) },
    'security-execution',
    hashes
  )?.verdict, 'block');
});

test('requires the adjudicator to resolve every finding exactly once', () => {
  const reviews = createReviewSet([
    review('evidence-ir', [finding('evidence-ir-001', 'low')]),
    review('security-execution'),
    review('mcp-agent')
  ], hashes);

  assert.throws(() => parseAdjudication({
    schemaVersion: 1,
    artifactHashes: hashes,
    reviewHashes: reviews.reviewHashes,
    verdict: 'pass',
    summary: 'No blocking issue.',
    decisions: [],
    requiredChanges: []
  }, reviews), /resolve every finding exactly once/);
});

test('allows a pass only when accepted findings are non-blocking', () => {
  const reviews = createReviewSet([
    review('evidence-ir'),
    review('security-execution'),
    review('mcp-agent', [finding('mcp-agent-001', 'medium')])
  ], hashes);
  const revise = parseAdjudication({
    schemaVersion: 1,
    artifactHashes: hashes,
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
  ], hashes);

  assert.throws(() => parseAdjudication({
    schemaVersion: 1,
    artifactHashes: hashes,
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
