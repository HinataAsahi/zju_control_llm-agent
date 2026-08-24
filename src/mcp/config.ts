import { realpath, stat } from 'node:fs/promises';
import { resolve } from 'node:path';

export interface Limits {
  inputLimitBytes: number;
  outputLimitBytes: number;
  timeoutMs: number;
}

export interface AppConfig {
  root: string;
  jqExecutable: string;
  limits: Limits;
  generationRoot?: string;
}

export const DEFAULT_LIMITS: Limits = {
  inputLimitBytes: 1024 * 1024,
  outputLimitBytes: 1024 * 1024,
  timeoutMs: 5000
};

export async function loadConfig(argv: string[]): Promise<AppConfig> {
  if (
    (argv.length !== 2 && argv.length !== 4)
    || argv[0] !== '--root'
    || !argv[1]
    || (argv.length === 4 && (argv[2] !== '--generation-root' || !argv[3]))
  ) {
    throw new Error('Expected --root <path> [--generation-root <repository-path>].');
  }

  const root = await canonicalDirectory(argv[1], 'Root');
  const generationRoot = argv[3] === undefined
    ? undefined
    : await canonicalDirectory(argv[3], 'Generation repository');

  return {
    root,
    jqExecutable: 'jq',
    limits: DEFAULT_LIMITS,
    ...(generationRoot ? { generationRoot } : {})
  };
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
