import * as z from 'zod/v4';
import type { CliEvidence } from './collector.js';
import type { SkillDraft } from './generator.js';
import { artifactHash } from './hash.js';
import type { ToolProfile } from './profile.js';
import type { ReviewImplementationSnapshot } from './review-context.js';
import {
  createArtifactHashes,
  evaluateReviewGate,
  parseAdjudication,
  parseReviewSet,
  type ReviewAdjudication,
  type ReviewSet
} from './review-protocol.js';
import type { CliIr } from './schema.js';

const approvalRecordSchema = z.strictObject({
  schemaVersion: z.literal(3),
  approvedAt: z.iso.datetime(),
  evidenceHash: z.string().regex(/^[a-f0-9]{64}$/),
  irHash: z.string().regex(/^[a-f0-9]{64}$/),
  profileHash: z.string().regex(/^[a-f0-9]{64}$/),
  skillHash: z.string().regex(/^[a-f0-9]{64}$/),
  implementationHash: z.string().regex(/^[a-f0-9]{64}$/),
  deterministicChecksHash: z.string().regex(/^[a-f0-9]{64}$/),
  reviewHashes: z.strictObject({
    'evidence-ir': z.string().regex(/^[a-f0-9]{64}$/),
    'security-execution': z.string().regex(/^[a-f0-9]{64}$/),
    'mcp-agent': z.string().regex(/^[a-f0-9]{64}$/)
  }),
  adjudicationHash: z.string().regex(/^[a-f0-9]{64}$/)
});

export type ApprovalRecord = z.infer<typeof approvalRecordSchema>;

export function createApprovalRecord(options: {
  evidence: CliEvidence;
  ir: CliIr;
  profile: ToolProfile;
  skill: SkillDraft;
  implementation: ReviewImplementationSnapshot;
  reviewSet: ReviewSet;
  adjudication: ReviewAdjudication;
  approvedAt?: Date;
}): ApprovalRecord {
  const artifactHashes = createArtifactHashes(options);
  const reviewSet = parseReviewSet(options.reviewSet, artifactHashes);
  const adjudication = parseAdjudication(options.adjudication, reviewSet);
  const gate = evaluateReviewGate(reviewSet, adjudication);
  if (!gate.passed) {
    throw new Error(`Multi-agent review gate did not pass: ${gate.verdict}.`);
  }
  return {
    schemaVersion: 3,
    approvedAt: (options.approvedAt ?? new Date()).toISOString(),
    evidenceHash: artifactHash(options.evidence),
    irHash: artifactHash(options.ir),
    profileHash: artifactHash(options.profile),
    skillHash: artifactHash(options.skill),
    implementationHash: artifactHash(options.implementation),
    deterministicChecksHash: reviewSet.deterministicChecksHash,
    reviewHashes: reviewSet.reviewHashes,
    adjudicationHash: artifactHash(adjudication)
  };
}

export function verifyApprovalRecord(
  value: unknown,
  evidence: CliEvidence,
  ir: CliIr,
  profile: ToolProfile,
  skill: SkillDraft,
  implementation: ReviewImplementationSnapshot,
  reviewSet: ReviewSet,
  adjudication: ReviewAdjudication
): boolean {
  const result = approvalRecordSchema.safeParse(value);
  if (!result.success) return false;
  try {
    const artifactHashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
    const validatedReviewSet = parseReviewSet(reviewSet, artifactHashes);
    const validatedAdjudication = parseAdjudication(adjudication, validatedReviewSet);
    return result.data.evidenceHash === artifactHash(evidence)
      && result.data.irHash === artifactHash(ir)
      && result.data.profileHash === artifactHash(profile)
      && result.data.skillHash === artifactHash(skill)
      && result.data.implementationHash === artifactHash(implementation)
      && result.data.deterministicChecksHash === validatedReviewSet.deterministicChecksHash
      && artifactHash(result.data.reviewHashes) === artifactHash(validatedReviewSet.reviewHashes)
      && result.data.adjudicationHash === artifactHash(validatedAdjudication)
      && evaluateReviewGate(validatedReviewSet, validatedAdjudication).passed;
  } catch {
    return false;
  }
}
