import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface Limits {
  inputLimitBytes: number;
  outputLimitBytes: number;
  timeoutMs: number;
}

export const TOOL_MODES = ['baseline', 'generated', 'both'] as const;
export type ToolMode = typeof TOOL_MODES[number];

export interface AppConfig {
  root: string;
  jqExecutable: string;
  limits: Limits;
  generationRoot?: string;
  toolMode?: ToolMode;
}

export const DEFAULT_LIMITS: Limits = {
  inputLimitBytes: 1024 * 1024,
  outputLimitBytes: 1024 * 1024,
  timeoutMs: 5000
};

export async function loadConfig(argv: string[]): Promise<AppConfig> {
  const values = parseOptionPairs(argv);
  const rootValue = values.get('--root');
  if (!rootValue) throw usageError();
  const root = await canonicalDirectory(rootValue, 'Root');
  const generationRootValue = values.get('--generation-root');
  const generationRoot = generationRootValue === undefined
    ? undefined
    : await canonicalDirectory(generationRootValue, 'Generation repository');
  const explicitMode = values.get('--tool-mode');
  const toolMode = explicitMode === undefined
    ? generationRoot ? 'both' : 'baseline'
    : parseToolMode(explicitMode);
  if ((toolMode === 'generated' || toolMode === 'both') && !generationRoot) {
    throw new Error(`Tool mode ${toolMode} requires --generation-root.`);
  }
  if (toolMode === 'baseline' && generationRoot && explicitMode !== undefined) {
    throw new Error('Baseline-only mode must not use --generation-root.');
  }

  return {
    root,
    jqExecutable: 'jq',
    limits: DEFAULT_LIMITS,
    toolMode,
    ...(generationRoot ? { generationRoot } : {})
  };
}

function parseOptionPairs(argv: string[]): Map<string, string> {
  if (argv.length === 0 || argv.length % 2 !== 0) throw usageError();
  const values = new Map<string, string>();
  for (let index = 0; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if (
      (name !== '--root' && name !== '--generation-root' && name !== '--tool-mode')
      || !value
      || values.has(name)
    ) throw usageError();
    values.set(name, value);
  }
  return values;
}

function parseToolMode(value: string): ToolMode {
  if (value === 'baseline' || value === 'generated' || value === 'both') return value;
  throw new Error('Tool mode must be baseline, generated, or both.');
}

function usageError(): Error {
  return new Error(
    'Expected --root <path> [--generation-root <repository-path>] '
    + '[--tool-mode baseline|generated|both].'
  );
}

async function canonicalDirectory(path: string, label: string): Promise<string> {
  let canonical: string;
  try {
    canonical = await realpath(resolve(path));
  } catch {
    throw new Error(`${label} path is not available.`);
  }
  let metadata;
  try {
    metadata = await stat(canonical);
  } catch {
    throw new Error(`${label} path is not available.`);
  }
  if (!metadata.isDirectory()) throw new Error(`${label} path must be a directory.`);
  return canonical;
}
