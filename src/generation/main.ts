import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createDeepSeekModelClient } from '../agent/deepseek-client.js';
import type { ModelTurnClient } from '../agent/model-client.js';
import { createApprovalRecord, verifyApprovalRecord } from './approval.js';
import {
  collectCliEvidence,
  parseCliEvidence,
  type CliEvidence
} from './collector.js';
import { loadDeepSeekApiKey } from './credentials.js';
import { createDeterministicReviewChecks } from './deterministic-review.js';
import { executeGeneratedTool } from './executor.js';
import {
  adjudicateGenerationReviews,
  extractCliIr,
  generateSkillDraft,
  GenerationStageOutputError,
  parseSkillDraft,
  proposeToolProfile,
  recoverCliIrFromFailure,
  reviewGenerationArtifacts
} from './generator.js';
import { artifactHash } from './hash.js';
import { materializeToolBundle } from './materializer.js';
import { parseToolProfile } from './profile.js';
import {
  collectReviewImplementation,
  type ReviewImplementationSnapshot
} from './review-context.js';
import {
  REVIEW_ROLES,
  createArtifactHashes,
  createReviewSet,
  evaluateReviewGate,
  parseAdjudication,
  parseAgentReview,
  parseReviewSet,
  recoverAgentReviewFromFailure,
  type AgentReview,
  type ReviewAdjudication,
  type ReviewArtifactHashes,
  type ReviewRole,
  type ReviewSet
} from './review-protocol.js';
import { renderMultiAgentReview } from './review.js';
import { parseCliIr } from './schema.js';
import {
  acquireGenerationLock,
  generationArtifactPath,
  readGenerationJson,
  writeGenerationJson,
  writeGenerationText
} from './storage.js';

const COMMANDS = ['collect', 'extract', 'propose', 'skill', 'review', 'materialize', 'verify'] as const;
type GenerationCommand = typeof COMMANDS[number];

export interface GenerationCommandOptions {
  repositoryRoot: string;
  collectEvidence?: () => Promise<CliEvidence>;
  loadApiKey?: () => Promise<string>;
  createClient?: (apiKey: string) => ModelTurnClient;
  createReviewClient?: (apiKey: string) => ModelTurnClient;
  collectImplementation?: () => Promise<ReviewImplementationSnapshot>;
  now?: () => Date;
}

export interface GenerationCommandSummary {
  command: GenerationCommand;
  status: 'collected' | 'generated' | 'revision-required' | 'approved' | 'materialized' | 'verified';
  artifact: string;
  usage?: {
    inputTokens: number;
    cachedInputTokens: number;
    outputTokens: number;
    totalTokens: number;
  };
}

type PublicUsage = NonNullable<GenerationCommandSummary['usage']>;

export async function runGenerationCommand(
  argv: readonly string[],
  options: GenerationCommandOptions
): Promise<GenerationCommandSummary> {
  const command = parseCommand(argv);
  const now = options.now ?? (() => new Date());
  const collectEvidence = options.collectEvidence ?? (() => collectCliEvidence({
    cliName: 'jq', executable: 'jq', collectedAt: now()
  }));
  const loadApiKey = options.loadApiKey ?? (() => loadDeepSeekApiKey());
  const createClient = options.createClient ?? (apiKey => createDeepSeekModelClient({ apiKey }));
  const createReviewClient = options.createReviewClient
    ?? options.createClient
    ?? (apiKey => createDeepSeekModelClient({ apiKey }));
  const collectImplementation = options.collectImplementation
    ?? (() => collectReviewImplementation(options.repositoryRoot));

  if (command === 'collect') {
    const evidence = await collectEvidence();
    const path = await writeGenerationJson(options.repositoryRoot, 'evidence.json', evidence);
    return { command, status: 'collected', artifact: path };
  }

  const evidence = parseCliEvidence(await readGenerationJson(options.repositoryRoot, 'evidence.json'));
  if (command === 'extract') {
    const failure = await readOptionalGenerationJson(options.repositoryRoot, 'ir-failure.json');
    const recovered = failure === undefined ? undefined : recoverCliIrFromFailure(failure, evidence);
    const result = recovered ?? await runPaidStage(
      options.repositoryRoot, 'ir-failure.json', now, async () => extractCliIr({
        evidence,
        client: createClient(await loadApiKey())
      })
    );
    const path = await writeGenerationJson(options.repositoryRoot, 'ir.json', result.artifact);
    await writeStageMetadata(options.repositoryRoot, 'ir-stage.json', result, now());
    return { command, status: 'generated', artifact: path, usage: publicUsage(result.usage) };
  }

  const ir = parseCliIr(await readGenerationJson(options.repositoryRoot, 'ir.json'), evidence);
  if (command === 'propose') {
    const client = createClient(await loadApiKey());
    const result = await runPaidStage(
      options.repositoryRoot,
      'profile-failure.json',
      now,
      () => proposeToolProfile({ ir, client })
    );
    const path = await writeGenerationJson(options.repositoryRoot, 'profile.json', result.artifact);
    await writeStageMetadata(options.repositoryRoot, 'profile-stage.json', result, now());
    return { command, status: 'generated', artifact: path, usage: publicUsage(result.usage) };
  }

  const profile = parseToolProfile(await readGenerationJson(options.repositoryRoot, 'profile.json'), ir);
  if (command === 'skill') {
    const client = createClient(await loadApiKey());
    const result = await runPaidStage(
      options.repositoryRoot,
      'skill-failure.json',
      now,
      () => generateSkillDraft({ ir, profile, client })
    );
    await writeGenerationJson(options.repositoryRoot, 'skill.json', result.artifact);
    const path = await writeGenerationText(
      options.repositoryRoot,
      'skill.md',
      result.artifact.skillMarkdown
    );
    await writeStageMetadata(options.repositoryRoot, 'skill-stage.json', result, now());
    return { command, status: 'generated', artifact: path, usage: publicUsage(result.usage) };
  }
  const skill = parseSkillDraft(
    await readGenerationJson(options.repositoryRoot, 'skill.json'),
    profile
  );
  const implementation = await collectImplementation();
  if (command === 'review') {
    const deterministicChecks = createDeterministicReviewChecks(materializeToolBundle(ir, profile));
    await writeGenerationJson(
      options.repositoryRoot,
      'deterministic-checks.json',
      { schemaVersion: 1, checks: deterministicChecks }
    );
    const failedChecks = deterministicChecks.filter(check => !check.passed);
    if (failedChecks.length > 0) {
      throw new Error(
        `Deterministic review checks failed: ${failedChecks.map(check => check.id).join(', ')}.`
      );
    }
    const releaseLock = await acquireGenerationLock(options.repositoryRoot, 'review');
    try {
    let apiKey: string | undefined;
    const reviewClient = async (): Promise<ModelTurnClient> => {
      apiKey ??= await loadApiKey();
      return createReviewClient(apiKey);
    };
    const artifactHashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
    const reviews = [];
    const paidResults = [];
    for (const role of REVIEW_ROLES) {
      const stored = await readOptionalGenerationJson(options.repositoryRoot, `${role}-review.json`);
      const cachedReview = stored === undefined
        ? undefined
        : matchingAgentReview(stored, role, artifactHashes);
      if (cachedReview !== undefined) {
        reviews.push(cachedReview);
        continue;
      }
      const failure = await readOptionalGenerationJson(
        options.repositoryRoot,
        `${role}-review-failure.json`
      );
      const recoveredReview = failure === undefined
        ? undefined
        : recoverAgentReviewFromFailure(failure, role, artifactHashes);
      if (recoveredReview !== undefined) {
        reviews.push(recoveredReview);
        await writeGenerationJson(
          options.repositoryRoot,
          `${role}-review.json`,
          recoveredReview
        );
        continue;
      }
      const result = await runPaidStage(
        options.repositoryRoot,
        `${role}-review-failure.json`,
        now,
        async () => reviewGenerationArtifacts({
          role,
          evidence,
          ir,
          profile,
          skill,
          implementation,
          deterministicChecks,
          client: await reviewClient()
        })
      );
      reviews.push(result.artifact);
      paidResults.push(result);
      await writeGenerationJson(options.repositoryRoot, `${role}-review.json`, result.artifact);
      await writeStageMetadata(
        options.repositoryRoot,
        `${role}-review-stage.json`,
        result,
        now()
      );
    }
    const reviewSet = createReviewSet(reviews, artifactHashes, deterministicChecks);
    await writeGenerationJson(options.repositoryRoot, 'review-set.json', reviewSet);
    const storedAdjudication = await readOptionalGenerationJson(
      options.repositoryRoot,
      'adjudication.json'
    );
    let adjudication;
    const cachedAdjudication = storedAdjudication === undefined
      ? undefined
      : matchingAdjudication(storedAdjudication, reviewSet);
    if (cachedAdjudication !== undefined) {
      adjudication = cachedAdjudication;
    } else {
      const adjudicationResult = await runPaidStage(
        options.repositoryRoot,
        'adjudication-failure.json',
        now,
        async () => adjudicateGenerationReviews({
          evidence,
          ir,
          profile,
          skill,
          implementation,
          reviewSet,
          client: await reviewClient()
        })
      );
      adjudication = adjudicationResult.artifact;
      paidResults.push(adjudicationResult);
      await writeGenerationJson(options.repositoryRoot, 'adjudication.json', adjudication);
      await writeStageMetadata(
        options.repositoryRoot,
        'adjudication-stage.json',
        adjudicationResult,
        now()
      );
    }
    const path = await writeGenerationText(
      options.repositoryRoot,
      'review.md',
      renderMultiAgentReview(evidence, ir, profile, reviewSet, adjudication)
    );
    const gate = evaluateReviewGate(reviewSet, adjudication);
    if (!gate.passed) {
      return {
        command,
        status: 'revision-required',
        artifact: path,
        usage: sumUsage(paidResults.map(result => result.usage))
      };
    }
    const approval = createApprovalRecord({
      evidence,
      ir,
      profile,
      skill,
      implementation,
      reviewSet,
      adjudication,
      approvedAt: now()
    });
    await writeGenerationJson(options.repositoryRoot, 'approval.json', approval);
    return {
      command,
      status: 'approved',
      artifact: path,
      usage: sumUsage(paidResults.map(result => result.usage))
    };
    } finally {
      await releaseLock();
    }
  }

  const artifactHashes = createArtifactHashes({ evidence, ir, profile, skill, implementation });
  const reviewSet = parseReviewSet(
    await readGenerationJson(options.repositoryRoot, 'review-set.json'),
    artifactHashes
  );
  const adjudication = parseAdjudication(
    await readGenerationJson(options.repositoryRoot, 'adjudication.json'),
    reviewSet
  );
  const approval = await readGenerationJson(options.repositoryRoot, 'approval.json');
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
    throw new Error('A passing multi-agent review is required for this command.');
  }
  const bundle = materializeToolBundle(ir, profile);
  if (command === 'materialize') {
    const path = await writeGenerationJson(options.repositoryRoot, 'bundle.json', bundle);
    return { command, status: 'materialized', artifact: path };
  }
  const checks = await verifyGeneratedBundle(bundle, evidence.cli.executable, options.repositoryRoot);
  const path = await writeGenerationJson(options.repositoryRoot, 'verification.json', {
    schemaVersion: 3,
    verifiedAt: now().toISOString(),
    evidenceHash: artifactHash(evidence),
    irHash: artifactHash(ir),
    profileHash: artifactHash(profile),
    implementationHash: artifactHash(implementation),
    deterministicChecksHash: reviewSet.deterministicChecksHash,
    reviewSetHash: artifactHash(reviewSet),
    adjudicationHash: artifactHash(adjudication),
    approvalHash: artifactHash(approval),
    skillHash: artifactHash(skill),
    checks
  });
  return { command, status: 'verified', artifact: path };
}

async function runPaidStage<T>(
  repositoryRoot: string,
  failureName: string,
  now: () => Date,
  operation: () => Promise<T>
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (error instanceof GenerationStageOutputError) {
      await writeGenerationJson(repositoryRoot, failureName, {
        schemaVersion: 1,
        failedAt: now().toISOString(),
        model: 'deepseek-v4-flash',
        promptHash: error.promptHash,
        usage: error.usage,
        reason: error.message,
        rawOutput: error.rawOutput
      });
    } else {
      const usage = safeErrorUsage(error);
      await writeGenerationJson(repositoryRoot, failureName, {
        schemaVersion: 1,
        failedAt: now().toISOString(),
        model: 'deepseek-v4-flash',
        reason: safeGenerationFailure(error),
        ...(usage ? { usage } : {})
      });
    }
    throw error;
  }
}

async function readOptionalGenerationJson(
  repositoryRoot: string,
  name: string
): Promise<unknown | undefined> {
  try {
    return await readGenerationJson(repositoryRoot, name);
  } catch (error) {
    if (isErrorCode(error, 'ENOENT')) return undefined;
    throw error;
  }
}

function matchingAgentReview(
  value: unknown,
  role: ReviewRole,
  artifactHashes: ReviewArtifactHashes
): AgentReview | undefined {
  try {
    return parseAgentReview(value, role, artifactHashes);
  } catch {
    return undefined;
  }
}

function matchingAdjudication(
  value: unknown,
  reviewSet: ReviewSet
): ReviewAdjudication | undefined {
  try {
    return parseAdjudication(value, reviewSet);
  } catch {
    return undefined;
  }
}

function safeGenerationFailure(error: unknown): string {
  if (error instanceof DOMException && error.name === 'AbortError') {
    return 'Generation stage request timed out.';
  }
  if (!isRecord(error)) return 'Generation stage request failed.';
  const name = safeProviderField(error.name);
  const status = Number.isSafeInteger(error.status) && (error.status as number) >= 100
    && (error.status as number) <= 599
    ? error.status as number
    : undefined;
  const providerError = isRecord(error.error) ? error.error : undefined;
  const providerCode = safeProviderField(providerError?.code);
  const details = [name, status === undefined ? undefined : `HTTP_${status}`, providerCode]
    .filter((value): value is string => value !== undefined);
  return details.length > 0
    ? `Generation stage request failed: ${details.join(':')}.`
    : 'Generation stage request failed.';
}

function safeErrorUsage(error: unknown): PublicUsage | undefined {
  if (!isRecord(error) || !isRecord(error.usage)) return undefined;
  const usage = error.usage;
  const fields = ['inputTokens', 'cachedInputTokens', 'outputTokens', 'totalTokens'] as const;
  if (!fields.every(field => Number.isSafeInteger(usage[field]) && (usage[field] as number) >= 0)) {
    return undefined;
  }
  return {
    inputTokens: usage.inputTokens as number,
    cachedInputTokens: usage.cachedInputTokens as number,
    outputTokens: usage.outputTokens as number,
    totalTokens: usage.totalTokens as number
  };
}

function safeProviderField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 && value.length <= 96
    && /^[A-Za-z0-9._:-]+$/.test(value)
    ? value
    : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isErrorCode(error: unknown, code: string): boolean {
  return isRecord(error) && error.code === code;
}

async function verifyGeneratedBundle(
  bundle: ReturnType<typeof materializeToolBundle>,
  executable: string,
  root: string
): Promise<{ id: string; success: true }[]> {
  const cases = [
    {
      id: 'inline-count',
      input: { filter: '.users | length', source: { type: 'inline', data: { users: [1, 2, 3] } } },
      expected: [3]
    },
    {
      id: 'inline-transform',
      input: { filter: '[.values[] | select(. >= 2)]', source: { type: 'inline', data: { values: [1, 2, 3] } } },
      expected: [[2, 3]]
    }
  ];
  const checks: { id: string; success: true }[] = [];
  for (const verificationCase of cases) {
    const output = await executeGeneratedTool({
      bundle, executable, root, input: verificationCase.input
    });
    if (!output.ok || JSON.stringify(output.values) !== JSON.stringify(verificationCase.expected)) {
      throw new Error(`Generated tool verification failed: ${verificationCase.id}.`);
    }
    checks.push({ id: verificationCase.id, success: true });
  }
  return checks;
}

async function writeStageMetadata(
  repositoryRoot: string,
  name: string,
  result: { model: string; promptHash: string; usage: unknown; artifact: unknown },
  generatedAt: Date
): Promise<void> {
  await writeGenerationJson(repositoryRoot, name, {
    schemaVersion: 1,
    generatedAt: generatedAt.toISOString(),
    model: result.model,
    promptHash: result.promptHash,
    artifactHash: artifactHash(result.artifact),
    usage: result.usage
  });
}

function publicUsage(usage: {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}): PublicUsage {
  return {
    inputTokens: usage.inputTokens,
    cachedInputTokens: usage.cachedInputTokens,
    outputTokens: usage.outputTokens,
    totalTokens: usage.totalTokens
  };
}

function sumUsage(usages: readonly {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
  totalTokens: number;
}[]): PublicUsage {
  return usages.reduce<PublicUsage>((sum, usage) => ({
    inputTokens: sum.inputTokens + usage.inputTokens,
    cachedInputTokens: sum.cachedInputTokens + usage.cachedInputTokens,
    outputTokens: sum.outputTokens + usage.outputTokens,
    totalTokens: sum.totalTokens + usage.totalTokens
  }), { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, totalTokens: 0 });
}

function parseCommand(argv: readonly string[]): GenerationCommand {
  if (argv.length !== 1 || !COMMANDS.includes(argv[0] as GenerationCommand)) {
    throw new Error(`Expected one generation command: ${COMMANDS.join(', ')}.`);
  }
  return argv[0] as GenerationCommand;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const summary = await runGenerationCommand(argv, { repositoryRoot: process.cwd() });
  console.log(JSON.stringify(summary));
}

function isEntrypoint(entrypoint: string | undefined): boolean {
  if (!entrypoint) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entrypoint)).href;
  } catch {
    return false;
  }
}

if (isEntrypoint(process.argv[1])) {
  main().catch(() => {
    console.error('Generation command failed. Inspect the private stage artifacts for details.');
    process.exitCode = 1;
  });
}
