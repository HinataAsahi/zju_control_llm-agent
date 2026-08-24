import * as z from 'zod/v4';
import { verifyApprovalRecord } from './approval.js';
import { parseCliEvidence } from './collector.js';
import { parseSkillDraft } from './generator.js';
import { artifactHash } from './hash.js';
import { materializeToolBundle, type GeneratedToolBundle } from './materializer.js';
import { parseToolProfile } from './profile.js';
import {
  collectReviewImplementation,
  type ReviewImplementationSnapshot
} from './review-context.js';
import {
  createArtifactHashes,
  parseAdjudication,
  parseReviewSet
} from './review-protocol.js';
import { parseCliIr } from './schema.js';
import { readGenerationJson } from './storage.js';

const hashSchema = z.string().regex(/^[a-f0-9]{64}$/);
const verificationRecordSchema = z.strictObject({
  schemaVersion: z.literal(3),
  verifiedAt: z.iso.datetime(),
  evidenceHash: hashSchema,
  irHash: hashSchema,
  profileHash: hashSchema,
  implementationHash: hashSchema,
  deterministicChecksHash: hashSchema,
  reviewSetHash: hashSchema,
  adjudicationHash: hashSchema,
  approvalHash: hashSchema,
  skillHash: hashSchema,
  checks: z.tuple([
    z.strictObject({ id: z.literal('inline-count'), success: z.literal(true) }),
    z.strictObject({ id: z.literal('inline-transform'), success: z.literal(true) })
  ])
});

export interface LoadApprovedGeneratedBundleOptions {
  collectImplementation?: () => Promise<ReviewImplementationSnapshot>;
}

export async function loadApprovedGeneratedBundle(
  repositoryRoot: string,
  options: LoadApprovedGeneratedBundleOptions = {}
): Promise<GeneratedToolBundle> {
  try {
    const evidence = parseCliEvidence(await readGenerationJson(repositoryRoot, 'evidence.json'));
    const ir = parseCliIr(await readGenerationJson(repositoryRoot, 'ir.json'), evidence);
    const profile = parseToolProfile(await readGenerationJson(repositoryRoot, 'profile.json'), ir);
    const skill = parseSkillDraft(await readGenerationJson(repositoryRoot, 'skill.json'), profile);
    const implementation = await (
      options.collectImplementation?.()
      ?? collectReviewImplementation(repositoryRoot)
    );
    const artifactHashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
    const reviewSet = parseReviewSet(
      await readGenerationJson(repositoryRoot, 'review-set.json'),
      artifactHashes
    );
    const adjudication = parseAdjudication(
      await readGenerationJson(repositoryRoot, 'adjudication.json'),
      reviewSet
    );
    const approval = await readGenerationJson(repositoryRoot, 'approval.json');
    if (!verifyApprovalRecord(
      approval,
      evidence,
      ir,
      profile,
      skill,
      implementation,
      reviewSet,
      adjudication
    )) {
      throw new Error('Approval record does not match the generation artifacts.');
    }
    const verification = verificationRecordSchema.parse(
      await readGenerationJson(repositoryRoot, 'verification.json')
    );
    if (
      verification.evidenceHash !== artifactHash(evidence)
      || verification.irHash !== artifactHash(ir)
      || verification.profileHash !== artifactHash(profile)
      || verification.implementationHash !== artifactHash(implementation)
      || verification.deterministicChecksHash !== reviewSet.deterministicChecksHash
      || verification.reviewSetHash !== artifactHash(reviewSet)
      || verification.adjudicationHash !== artifactHash(adjudication)
      || verification.approvalHash !== artifactHash(approval)
      || verification.skillHash !== artifactHash(skill)
    ) {
      throw new Error('Verification record does not match the approved generation artifacts.');
    }
    return materializeToolBundle(ir, profile);
  } catch {
    throw new Error('Unable to load a valid approved generated bundle.');
  }
}
