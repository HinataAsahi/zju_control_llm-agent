import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { loadDeepSeekApiKey } from '../generation/credentials.js';
import {
  runStage2bSmoke,
  type Stage2bDependencies
} from './stage2b.js';
import {
  writeStage2bRecord,
  type Stage2bRecord,
  type Stage2bTaskId
} from './stage2b-record.js';

type ComparisonTaskId = Extract<Stage2bTaskId, 'T2' | 'T7'>;
type ToolImplementation = 'baseline' | 'generated';

interface ComparisonRunSummary {
  implementation: ToolImplementation;
  runId: string;
  status: Stage2bRecord['status'];
  taskSuccess: boolean | null;
  recoverySuccess: boolean | null;
  toolCalls: number;
  usage: Stage2bRecord['usage'];
  recordPath: string;
}

export interface Stage3ComparisonResult {
  schemaVersion: 1;
  taskId: ComparisonTaskId;
  condition: 'description';
  status: 'completed' | 'stopped';
  runs: ComparisonRunSummary[];
  usage: Stage2bRecord['usage'];
}

export interface Stage3ComparisonDependencies {
  runSmoke?: typeof runStage2bSmoke;
  writeRecord?: typeof writeStage2bRecord;
}

export async function runStage3ToolComparison(options: {
  repositoryRoot: string;
  taskId: ComparisonTaskId;
  apiKey: string;
  stage2bDependencies?: Partial<Stage2bDependencies>;
  dependencies?: Stage3ComparisonDependencies;
}): Promise<Stage3ComparisonResult> {
  const repositoryRoot = resolve(options.repositoryRoot);
  const runSmoke = options.dependencies?.runSmoke ?? runStage2bSmoke;
  const writeRecord = options.dependencies?.writeRecord ?? writeStage2bRecord;
  const runs: ComparisonRunSummary[] = [];

  const baseline = await runSmoke({
    repositoryRoot,
    taskId: options.taskId,
    condition: 'description',
    apiKey: options.apiKey,
    toolMode: 'baseline',
    ...(options.stage2bDependencies ? { dependencies: options.stage2bDependencies } : {})
  });
  runs.push(await summarizeRun(repositoryRoot, 'baseline', baseline, writeRecord));
  if (baseline.status !== 'completed') return result(options.taskId, 'stopped', runs);

  const generated = await runSmoke({
    repositoryRoot,
    taskId: options.taskId,
    condition: 'description',
    apiKey: options.apiKey,
    generationRoot: repositoryRoot,
    toolMode: 'generated',
    ...(options.stage2bDependencies ? { dependencies: options.stage2bDependencies } : {})
  });
  runs.push(await summarizeRun(repositoryRoot, 'generated', generated, writeRecord));
  return result(options.taskId, generated.status === 'completed' ? 'completed' : 'stopped', runs);
}

export async function main(
  argv = process.argv.slice(2),
  options: {
    repositoryRoot?: string;
    loadApiKey?: typeof loadDeepSeekApiKey;
    writeOutput?: (text: string) => void;
    dependencies?: Stage3ComparisonDependencies;
    stage2bDependencies?: Partial<Stage2bDependencies>;
  } = {}
): Promise<number> {
  const taskId = parseArgs(argv);
  const repositoryRoot = resolve(options.repositoryRoot ?? process.cwd());
  const apiKey = await (options.loadApiKey ?? loadDeepSeekApiKey)();
  const comparison = await runStage3ToolComparison({
    repositoryRoot,
    taskId,
    apiKey,
    ...(options.dependencies ? { dependencies: options.dependencies } : {}),
    ...(options.stage2bDependencies ? { stage2bDependencies: options.stage2bDependencies } : {})
  });
  (options.writeOutput ?? (text => { process.stdout.write(text); }))(
    `${JSON.stringify(comparison, null, 2)}\n`
  );
  return comparison.status === 'completed' ? 0 : 1;
}

async function summarizeRun(
  repositoryRoot: string,
  implementation: ToolImplementation,
  record: Stage2bRecord,
  writeRecord: typeof writeStage2bRecord
): Promise<ComparisonRunSummary> {
  return {
    implementation,
    runId: record.runId,
    status: record.status,
    taskSuccess: record.taskSuccess,
    recoverySuccess: record.recoverySuccess,
    toolCalls: record.toolCalls,
    usage: record.usage,
    recordPath: await writeRecord(repositoryRoot, record)
  };
}

function result(
  taskId: ComparisonTaskId,
  status: Stage3ComparisonResult['status'],
  runs: ComparisonRunSummary[]
): Stage3ComparisonResult {
  return {
    schemaVersion: 1,
    taskId,
    condition: 'description',
    status,
    runs,
    usage: runs.reduce((total, run) => ({
      inputTokens: total.inputTokens + run.usage.inputTokens,
      cachedInputTokens: total.cachedInputTokens + run.usage.cachedInputTokens,
      outputTokens: total.outputTokens + run.usage.outputTokens,
      reasoningOutputTokens: total.reasoningOutputTokens + run.usage.reasoningOutputTokens,
      totalTokens: total.totalTokens + run.usage.totalTokens
    }), emptyUsage())
  };
}

function emptyUsage(): Stage2bRecord['usage'] {
  return {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    reasoningOutputTokens: 0,
    totalTokens: 0
  };
}

function parseArgs(argv: string[]): ComparisonTaskId {
  if (argv.length === 2 && argv[0] === '--task' && (argv[1] === 'T2' || argv[1] === 'T7')) {
    return argv[1];
  }
  throw new Error('Expected --task T2|T7.');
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
  main().then(code => { process.exitCode = code; }).catch(() => {
    console.error('Stage 3 tool comparison failed.');
    process.exitCode = 1;
  });
}
