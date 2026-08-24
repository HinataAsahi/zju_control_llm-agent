import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { sha256 } from './collector.js';
import type { ReviewRole } from './review-protocol.js';

const REVIEW_IMPLEMENTATION_FILES = [
  'src/generation/materializer.ts',
  'src/generation/executor.ts',
  'src/generation/execution-contract.ts',
  'src/generation/deterministic-review.ts',
  'src/generation/approved-bundle.ts',
  'src/mcp/source-resolver.ts',
  'src/mcp/config.ts',
  'src/mcp/server.ts',
  'src/mcp/generated-tool.ts',
  'src/mcp/jq-schema.ts',
  'src/agent/mcp-tool-bridge.ts',
  'src/generation/generator.ts'
] as const;

export interface ReviewImplementationSnapshot {
  schemaVersion: 1;
  files: {
    path: string;
    sha256: string;
    content: string;
  }[];
}

export async function collectReviewImplementation(
  repositoryRoot: string
): Promise<ReviewImplementationSnapshot> {
  const root = resolve(repositoryRoot);
  const files = await Promise.all(REVIEW_IMPLEMENTATION_FILES.map(async path => {
    const content = await readFile(join(root, path), 'utf8');
    return { path, sha256: sha256(content), content };
  }));
  return { schemaVersion: 1, files };
}

export function implementationContextForRole(
  snapshot: ReviewImplementationSnapshot,
  role: ReviewRole
): ReviewImplementationSnapshot {
  const included = role === 'evidence-ir'
    ? []
    : role === 'security-execution'
      ? [
          'src/generation/materializer.ts',
          'src/generation/executor.ts',
          'src/generation/execution-contract.ts',
          'src/generation/deterministic-review.ts',
          'src/generation/approved-bundle.ts',
          'src/mcp/generated-tool.ts',
          'src/mcp/source-resolver.ts'
        ]
      : [
          'src/generation/materializer.ts',
          'src/generation/approved-bundle.ts',
          'src/mcp/config.ts',
          'src/mcp/server.ts',
          'src/mcp/generated-tool.ts',
          'src/agent/mcp-tool-bridge.ts',
          'src/generation/generator.ts'
        ];
  return {
    schemaVersion: 1,
    files: snapshot.files.filter(file => included.includes(file.path))
  };
}
