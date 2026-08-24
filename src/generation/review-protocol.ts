import * as z from 'zod/v4';
import {
  DETERMINISTIC_CHECK_IDS,
  type DeterministicReviewCheck
} from './deterministic-review.js';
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

const findingPathSchema = z.string()
  .min(1)
  .max(256)
  .regex(/^(evidence|ir|profile|materializer|executor|mcp|skill)(?:\.|\[|$)/);

const findingDraftSchema = z.strictObject({
  id: z.string().regex(/^(evidence-ir|security-execution|mcp-agent)-[0-9]{3}$/),
  severity: z.enum(['low', 'medium', 'high', 'critical']),
  category: z.string().min(1).max(80),
  path: findingPathSchema,
  deterministicCheckId: z.enum(DETERMINISTIC_CHECK_IDS).nullable(),
  evidence: z.string().min(1).max(600),
  explanation: z.string().min(1).max(600),
  recommendation: z.string().min(1).max(600)
});

const findingSchema = findingDraftSchema.extend({
  artifact: z.enum(['evidence', 'ir', 'profile', 'materializer', 'executor', 'mcp', 'skill'])
});

const agentReviewDraftSchema = z.strictObject({
  schemaVersion: z.literal(2),
  role: z.enum(REVIEW_ROLES),
  artifactHashes: artifactHashesSchema,
  summary: z.string().min(1).max(2_000),
  findings: z.array(findingDraftSchema).max(12)
});

const agentReviewSchema = z.strictObject({
  schemaVersion: z.literal(2),
  role: z.enum(REVIEW_ROLES),
  artifactHashes: artifactHashesSchema,
  verdict: z.enum(['pass', 'revise', 'block']),
  summary: z.string().min(1).max(2_000),
  findings: z.array(findingSchema).max(12)
});

export type AgentReview = z.infer<typeof agentReviewSchema>;

const deterministicCheckSchema = z.strictObject({
  id: z.enum(DETERMINISTIC_CHECK_IDS),
  passed: z.boolean(),
  evidence: z.string().min(1).max(600)
});

const reviewHashesSchema = z.strictObject({
  'evidence-ir': hashSchema,
  'security-execution': hashSchema,
  'mcp-agent': hashSchema
});

const reviewSetSchema = z.strictObject({
  schemaVersion: z.literal(2),
  artifactHashes: artifactHashesSchema,
  deterministicChecksHash: hashSchema,
  deterministicChecks: z.array(deterministicCheckSchema).length(DETERMINISTIC_CHECK_IDS.length),
  reviewHashes: reviewHashesSchema,
  reviews: z.tuple([
    agentReviewSchema,
    agentReviewSchema,
    agentReviewSchema
  ])
});

export type ReviewSet = z.infer<typeof reviewSetSchema>;

const adjudicationSchema = z.strictObject({
  schemaVersion: z.literal(2),
  artifactHashes: artifactHashesSchema,
  deterministicChecksHash: hashSchema,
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

const adjudicationDraftSchema = adjudicationSchema.omit({ verdict: true });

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

export function parseAgentReviewDraft(
  value: unknown,
  expectedRole: ReviewRole,
  expectedHashes: ReviewArtifactHashes
): AgentReview {
  const draft = agentReviewDraftSchema.parse(withoutDerivedReviewFields(value));
  if (draft.role !== expectedRole) throw new Error(`Review role does not match ${expectedRole}.`);
  if (!sameRecord(draft.artifactHashes, expectedHashes)) {
    throw new Error('Review artifact hashes do not match the reviewed artifacts.');
  }
  const findings = draft.findings.map(finding => ({
    ...finding,
    artifact: artifactFromPath(finding.path)
  }));
  return parseAgentReview({
    ...draft,
    verdict: verdictForSeverities(findings.map(finding => finding.severity)),
    findings
  }, expectedRole, expectedHashes);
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
      return parseAgentReviewDraft(parsed, expectedRole, expectedHashes);
    } catch {
      return parseAgentReview(parsed, expectedRole, expectedHashes);
    }
  } catch {
    return undefined;
  }
}

export function createReviewSet(
  values: readonly AgentReview[],
  expectedHashes: ReviewArtifactHashes,
  deterministicChecks: readonly DeterministicReviewCheck[]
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
  const checks = parseDeterministicChecks(deterministicChecks);
  if (checks.some(check => !check.passed)) {
    throw new Error('Review set cannot include a failed deterministic check.');
  }
  return reviewSetSchema.parse({
    schemaVersion: 2,
    artifactHashes: expectedHashes,
    deterministicChecksHash: artifactHash(checks),
    deterministicChecks: checks,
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
  const rebuilt = createReviewSet(parsed.reviews, expectedHashes, parsed.deterministicChecks);
  if (
    artifactHash(parsed.artifactHashes) !== artifactHash(rebuilt.artifactHashes)
    || parsed.deterministicChecksHash !== rebuilt.deterministicChecksHash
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
    || adjudication.deterministicChecksHash !== reviewSet.deterministicChecksHash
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
  const passedChecks = new Set(
    reviewSet.deterministicChecks.filter(check => check.passed).map(check => check.id)
  );
  for (const decision of adjudication.decisions) {
    const finding = findings.get(decision.findingId);
    if (
      decision.disposition === 'accept'
      && finding?.deterministicCheckId
      && passedChecks.has(finding.deterministicCheckId)
    ) {
      throw new Error(
        `Accepted finding ${finding.id} contradicts passed deterministic check ${finding.deterministicCheckId}.`
      );
    }
  }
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

export function parseAdjudicationDraft(
  value: unknown,
  reviewSet: ReviewSet
): ReviewAdjudication {
  const draft = adjudicationDraftSchema.parse(withoutDerivedAdjudicationFields(value));
  const findings = new Map(
    reviewSet.reviews.flatMap(review => review.findings).map(finding => [finding.id, finding])
  );
  const acceptedSeverities = draft.decisions
    .filter(decision => decision.disposition === 'accept')
    .map(decision => findings.get(decision.findingId)?.severity)
    .filter((severity): severity is AgentReview['findings'][number]['severity'] => severity !== undefined);
  return parseAdjudication({
    ...draft,
    verdict: verdictForSeverities(acceptedSeverities)
  }, reviewSet);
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

function parseDeterministicChecks(
  values: readonly DeterministicReviewCheck[]
): DeterministicReviewCheck[] {
  const checks = z.array(deterministicCheckSchema)
    .length(DETERMINISTIC_CHECK_IDS.length)
    .parse(values);
  const ids = checks.map(check => check.id);
  if (
    new Set(ids).size !== DETERMINISTIC_CHECK_IDS.length
    || DETERMINISTIC_CHECK_IDS.some(id => !ids.includes(id))
  ) {
    throw new Error('Deterministic review checks must contain every check exactly once.');
  }
  return DETERMINISTIC_CHECK_IDS.map(id => checks.find(check => check.id === id)!);
}

function artifactFromPath(path: string): AgentReview['findings'][number]['artifact'] {
  const prefix = path.match(/^[a-z-]+/)?.[0];
  if (
    prefix === 'evidence' || prefix === 'ir' || prefix === 'profile'
    || prefix === 'materializer' || prefix === 'executor' || prefix === 'mcp'
    || prefix === 'skill'
  ) return prefix;
  throw new Error(`Unable to derive review artifact from path ${path}.`);
}

function withoutDerivedReviewFields(value: unknown): unknown {
  if (!isUnknownRecord(value)) return value;
  const { verdict: _verdict, ...draft } = value;
  if (!Array.isArray(draft.findings)) return draft;
  return {
    ...draft,
    findings: draft.findings.map(finding => {
      if (!isUnknownRecord(finding)) return finding;
      const { artifact: _artifact, ...findingDraft } = finding;
      return {
        ...findingDraft,
        path: typeof findingDraft.path === 'string'
          ? findingDraft.path
              .replace(/^bundle(?=\.|\[|$)/, 'materializer')
              .replace(/^source-resolver(?=\.|\[|$)/, 'mcp.source-resolver')
          : findingDraft.path
      };
    })
  };
}

function withoutDerivedAdjudicationFields(value: unknown): unknown {
  if (!isUnknownRecord(value)) return value;
  const { verdict: _verdict, ...draft } = value;
  return draft;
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
