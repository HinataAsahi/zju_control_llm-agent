import * as z from 'zod/v4';
import { artifactHash } from './hash.js';

export const REVIEW_ROLES = [
  'evidence-ir',
  'security-execution',
  'mcp-agent'
] as const;

export type ReviewRole = typeof REVIEW_ROLES[number];

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const artifactHashesSchema = z.strictObject({
  evidenceHash: hashSchema,
  irHash: hashSchema,
  profileHash: hashSchema,
  skillHash: hashSchema,
  implementationHash: hashSchema
});

export type ReviewArtifactHashes = z.infer<typeof artifactHashesSchema>;

const findingSchema = z.strictObject({
  id: z.string().regex(/^(evidence-ir|security-execution|mcp-agent)-[0-9]{3}$/),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  category: z.string().min(1).max(80),
  artifact: z.enum(['evidence', 'ir', 'profile', 'materializer', 'executor', 'mcp', 'skill']),
  path: z.string().min(1).max(256),
  evidence: z.string().min(1).max(600),
  explanation: z.string().min(1).max(600),
  recommendation: z.string().min(1).max(600)
});

const agentReviewSchema = z.strictObject({
  schemaVersion: z.literal(1),
  role: z.enum(REVIEW_ROLES),
  artifactHashes: artifactHashesSchema,
  verdict: z.enum(['pass', 'revise', 'block']),
  summary: z.string().min(1).max(2_000),
  findings: z.array(findingSchema).max(12)
});

export type AgentReview = z.infer<typeof agentReviewSchema>;

const reviewHashesSchema = z.strictObject({
  'evidence-ir': hashSchema,
  'security-execution': hashSchema,
  'mcp-agent': hashSchema
});

const reviewSetSchema = z.strictObject({
  schemaVersion: z.literal(1),
  artifactHashes: artifactHashesSchema,
  reviewHashes: reviewHashesSchema,
  reviews: z.tuple([
    agentReviewSchema,
    agentReviewSchema,
    agentReviewSchema
  ])
});

export type ReviewSet = z.infer<typeof reviewSetSchema>;

const adjudicationSchema = z.strictObject({
  schemaVersion: z.literal(1),
  artifactHashes: artifactHashesSchema,
  reviewHashes: reviewHashesSchema,
  verdict: z.enum(['pass', 'revise', 'block']),
  summary: z.string().min(1).max(800),
  decisions: z.array(z.strictObject({
    findingId: z.string().regex(/^(evidence-ir|security-execution|mcp-agent)-[0-9]{3}$/),
    disposition: z.enum(['accept', 'reject']),
    reason: z.string().min(1).max(600)
  })).max(36),
  requiredChanges: z.array(z.string().min(1).max(600)).max(24)
});

export type ReviewAdjudication = z.infer<typeof adjudicationSchema>;

export function createArtifactHashes(options: {
  evidence: { evidenceHash: string };
  ir: unknown;
  profile: unknown;
  skill: unknown;
  implementation: unknown;
}): ReviewArtifactHashes {
  return artifactHashesSchema.parse({
    evidenceHash: artifactHash(options.evidence),
    irHash: artifactHash(options.ir),
    profileHash: artifactHash(options.profile),
    skillHash: artifactHash(options.skill),
    implementationHash: artifactHash(options.implementation)
  });
}

export function parseAgentReview(
  value: unknown,
  expectedRole: ReviewRole,
  expectedHashes: ReviewArtifactHashes
): AgentReview {
  const review = agentReviewSchema.parse(value);
  if (review.role !== expectedRole) {
    throw new Error(`Review role does not match ${expectedRole}.`);
  }
  if (!sameRecord(review.artifactHashes, expectedHashes)) {
    throw new Error('Review artifact hashes do not match the reviewed artifacts.');
  }
  if (review.findings.some(finding => !finding.id.startsWith(`${expectedRole}-`))) {
    throw new Error(`Review finding IDs must use the ${expectedRole} role prefix.`);
  }
  const ids = review.findings.map(finding => finding.id);
  if (new Set(ids).size !== ids.length) {
    throw new Error(`Review ${expectedRole} contains duplicate finding IDs.`);
  }
  const expectedVerdict = verdictForSeverities(review.findings.map(finding => finding.severity));
  if (review.verdict !== expectedVerdict) {
    throw new Error('Review verdict does not match finding severity.');
  }
  return review;
}

export function recoverAgentReviewFromFailure(
  value: unknown,
  expectedRole: ReviewRole,
  expectedHashes: ReviewArtifactHashes
): AgentReview | undefined {
  if (!isUnknownRecord(value) || typeof value.rawOutput !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(value.rawOutput);
    try {
      return parseAgentReview(parsed, expectedRole, expectedHashes);
    } catch {
      if (!isUnknownRecord(parsed) || !Array.isArray(parsed.findings)) return undefined;
      const severities = parsed.findings
        .map(finding => isUnknownRecord(finding) ? finding.severity : undefined)
        .filter((severity): severity is AgentReview['findings'][number]['severity'] => (
          severity === 'low' || severity === 'medium' || severity === 'high' || severity === 'critical'
        ));
      if (severities.length !== parsed.findings.length) return undefined;
      return parseAgentReview({
        ...parsed,
        verdict: verdictForSeverities(severities)
      }, expectedRole, expectedHashes);
    }
  } catch {
    return undefined;
  }
}

export function createReviewSet(
  values: readonly AgentReview[],
  expectedHashes: ReviewArtifactHashes
): ReviewSet {
  if (values.length !== REVIEW_ROLES.length) {
    throw new Error('Review set must contain exactly one review from each role.');
  }
  const byRole = new Map(values.map(review => [review.role, review]));
  if (byRole.size !== REVIEW_ROLES.length || REVIEW_ROLES.some(role => !byRole.has(role))) {
    throw new Error('Review set must contain exactly one review from each role.');
  }
  const reviews = REVIEW_ROLES.map(role => parseAgentReview(byRole.get(role), role, expectedHashes)) as [
    AgentReview,
    AgentReview,
    AgentReview
  ];
  const ids = reviews.flatMap(review => review.findings.map(finding => finding.id));
  if (new Set(ids).size !== ids.length) {
    throw new Error('Review set contains duplicate finding IDs.');
  }
  return reviewSetSchema.parse({
    schemaVersion: 1,
    artifactHashes: expectedHashes,
    reviewHashes: {
      'evidence-ir': artifactHash(reviews[0]),
      'security-execution': artifactHash(reviews[1]),
      'mcp-agent': artifactHash(reviews[2])
    },
    reviews
  });
}

export function parseReviewSet(
  value: unknown,
  expectedHashes: ReviewArtifactHashes
): ReviewSet {
  const parsed = reviewSetSchema.parse(value);
  const rebuilt = createReviewSet(parsed.reviews, expectedHashes);
  if (
    artifactHash(parsed.artifactHashes) !== artifactHash(rebuilt.artifactHashes)
    || artifactHash(parsed.reviewHashes) !== artifactHash(rebuilt.reviewHashes)
  ) {
    throw new Error('Persisted review set hashes do not match its reviews.');
  }
  return rebuilt;
}

export function parseAdjudication(
  value: unknown,
  reviewSet: ReviewSet
): ReviewAdjudication {
  const adjudication = adjudicationSchema.parse(value);
  if (
    !sameRecord(adjudication.artifactHashes, reviewSet.artifactHashes)
    || !sameRecord(adjudication.reviewHashes, reviewSet.reviewHashes)
  ) {
    throw new Error('Adjudication hashes do not match the review set.');
  }
  const findingIds = reviewSet.reviews.flatMap(review => review.findings.map(finding => finding.id));
  const decisionIds = adjudication.decisions.map(decision => decision.findingId);
  if (
    decisionIds.length !== findingIds.length
    || new Set(decisionIds).size !== decisionIds.length
    || findingIds.some(id => !decisionIds.includes(id))
  ) {
    throw new Error('Adjudication must resolve every finding exactly once.');
  }
  const findings = new Map(reviewSet.reviews.flatMap(review => review.findings).map(finding => [finding.id, finding]));
  const acceptedSeverities = adjudication.decisions
    .filter(decision => decision.disposition === 'accept')
    .map(decision => findings.get(decision.findingId)?.severity)
    .filter((severity): severity is NonNullable<typeof severity> => severity !== undefined);
  const expectedVerdict = verdictForSeverities(acceptedSeverities);
  if (adjudication.verdict !== expectedVerdict) {
    throw new Error('Adjudication verdict does not match accepted finding severity.');
  }
  if (expectedVerdict === 'pass' && adjudication.requiredChanges.length > 0) {
    throw new Error('Passing adjudication cannot require changes.');
  }
  if (expectedVerdict !== 'pass' && adjudication.requiredChanges.length === 0) {
    throw new Error('Non-passing adjudication must describe required changes.');
  }
  return adjudication;
}

export function evaluateReviewGate(
  reviewSet: ReviewSet,
  adjudication: ReviewAdjudication
): {
  passed: boolean;
  verdict: ReviewAdjudication['verdict'];
  blockingFindingIds: string[];
} {
  const findingById = new Map(
    reviewSet.reviews.flatMap(review => review.findings).map(finding => [finding.id, finding])
  );
  const blockingFindingIds = adjudication.decisions
    .filter(decision => decision.disposition === 'accept')
    .filter(decision => {
      const severity = findingById.get(decision.findingId)?.severity;
      return severity === 'medium' || severity === 'high' || severity === 'critical';
    })
    .map(decision => decision.findingId)
    .sort();
  return {
    passed: adjudication.verdict === 'pass' && blockingFindingIds.length === 0,
    verdict: adjudication.verdict,
    blockingFindingIds
  };
}

function verdictForSeverities(
  severities: readonly AgentReview['findings'][number]['severity'][]
): AgentReview['verdict'] {
  if (severities.some(severity => severity === 'high' || severity === 'critical')) return 'block';
  if (severities.includes('medium')) return 'revise';
  return 'pass';
}

function sameRecord(
  left: Record<string, string>,
  right: Record<string, string>
): boolean {
  return Object.keys(left).length === Object.keys(right).length
    && Object.entries(left).every(([key, value]) => right[key] === value);
}

function isUnknownRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
