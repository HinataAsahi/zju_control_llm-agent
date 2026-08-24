import { Buffer } from 'node:buffer';
import { appendBoundedOutputChunk, buildGeneratedArgv } from './execution-contract.js';
import type { GeneratedToolBundle } from './materializer.js';

export const DETERMINISTIC_CHECK_IDS = [
  'argv-boundary',
  'cumulative-output-budget',
  'inline-json-schema',
  'file-source-schema',
  'public-output-envelope'
] as const;

export type DeterministicCheckId = typeof DETERMINISTIC_CHECK_IDS[number];

export interface DeterministicReviewCheck {
  id: DeterministicCheckId;
  passed: boolean;
  evidence: string;
}

export function createDeterministicReviewChecks(
  bundle: GeneratedToolBundle
): DeterministicReviewCheck[] {
  return [
    checkArgvBoundary(bundle),
    checkCumulativeOutputBudget(bundle),
    checkInlineJsonSchema(bundle),
    checkFileSourceSchema(bundle),
    checkPublicOutputEnvelope(bundle)
  ];
}

function checkFileSourceSchema(bundle: GeneratedToolBundle): DeterministicReviewCheck {
  const source = bundle.inputSchema.properties.source;
  const variants = isRecord(source) && Array.isArray(source.oneOf) ? source.oneOf : [];
  const file = variants.find(variant => (
    isRecord(variant)
    && isRecord(variant.properties)
    && isRecord(variant.properties.type)
    && variant.properties.type.const === 'file'
  ));
  const path = isRecord(file) && isRecord(file.properties)
    ? file.properties.path
    : undefined;
  const passed = isRecord(path)
    && path.type === 'string'
    && path.minLength === 1
    && path.maxLength === 4096
    && path['x-maxUtf8Bytes'] === 4096
    && typeof path.pattern === 'string'
    && typeof path.description === 'string';
  return result(
    'file-source-schema',
    passed,
    JSON.stringify({
      bounded: isRecord(path) && path.maxLength === 4096 && path['x-maxUtf8Bytes'] === 4096,
      rootRelative: isRecord(path) && typeof path.pattern === 'string',
      described: isRecord(path) && typeof path.description === 'string'
    })
  );
}

function checkArgvBoundary(bundle: GeneratedToolBundle): DeterministicReviewCheck {
  const moduleRoot = '/isolated/generated-jq-modules';
  try {
    const args = buildGeneratedArgv(
      bundle.execution.fixedArgv,
      ['.'],
      moduleRoot,
      bundle.execution.hardening.isolatedModuleSearch
    );
    const expected = ['--compact-output', '--library-path', moduleRoot, '--', '.'];
    return result('argv-boundary', sameArray(args, expected), JSON.stringify({ args, expected }));
  } catch {
    return result('argv-boundary', false, 'Generated argv construction rejected the materialized contract.');
  }
}

function checkCumulativeOutputBudget(bundle: GeneratedToolBundle): DeterministicReviewCheck {
  const chunks: Buffer[] = [];
  const limit = bundle.execution.limits.outputBytes;
  const firstSize = Math.floor(limit / 2);
  const firstBytes = appendBoundedOutputChunk(chunks, 0, Buffer.alloc(firstSize), limit);
  const cumulativeBytes = appendBoundedOutputChunk(
    chunks,
    firstBytes ?? 0,
    Buffer.alloc(limit - firstSize),
    limit
  );
  const rejectedBytes = appendBoundedOutputChunk(chunks, cumulativeBytes ?? 0, Buffer.alloc(1), limit);
  return result(
    'cumulative-output-budget',
    firstBytes === firstSize
      && cumulativeBytes === limit
      && rejectedBytes === undefined
      && chunks.length === 2,
    `limit=${limit}; first=${firstBytes ?? 'rejected'}; cumulative=${cumulativeBytes ?? 'rejected'}; overflow=${rejectedBytes ?? 'rejected'}; retained=${chunks.length}`
  );
}

function checkInlineJsonSchema(bundle: GeneratedToolBundle): DeterministicReviewCheck {
  const source = bundle.inputSchema.properties.source;
  const variants = isRecord(source) && Array.isArray(source.oneOf) ? source.oneOf : [];
  const inline = variants.find(variant => (
    isRecord(variant)
    && isRecord(variant.properties)
    && isRecord(variant.properties.type)
    && variant.properties.type.const === 'inline'
  ));
  const data = isRecord(inline) && isRecord(inline.properties)
    ? inline.properties.data
    : undefined;
  const expected = ['object', 'array', 'string', 'number', 'boolean', 'null'];
  const actual = isRecord(data) && Array.isArray(data.type) ? data.type : [];
  return result(
    'inline-json-schema',
    sameArray(actual, expected) && typeof (isRecord(data) ? data.description : undefined) === 'string',
    JSON.stringify({ type: actual, described: typeof (isRecord(data) ? data.description : undefined) === 'string' })
  );
}

function checkPublicOutputEnvelope(bundle: GeneratedToolBundle): DeterministicReviewCheck {
  const variants = Array.isArray(bundle.outputSchema.oneOf) ? bundle.outputSchema.oneOf : [];
  const success = variants.find(variant => variantHasConst(variant, 'ok', true));
  const failure = variants.find(variant => variantHasConst(variant, 'ok', false));
  const passed = hasRequired(success, ['ok', 'values', 'exitCode'])
    && hasRequired(failure, ['ok', 'error', 'exitCode']);
  return result(
    'public-output-envelope',
    passed,
    JSON.stringify({ success: success !== undefined, failure: failure !== undefined })
  );
}

function variantHasConst(value: unknown, property: string, expected: unknown): boolean {
  return isRecord(value)
    && isRecord(value.properties)
    && isRecord(value.properties[property])
    && value.properties[property].const === expected;
}

function hasRequired(value: unknown, expected: readonly string[]): boolean {
  if (!isRecord(value) || !Array.isArray(value.required)) return false;
  const required = value.required;
  return expected.every(field => required.includes(field));
}

function result(
  id: DeterministicCheckId,
  passed: boolean,
  evidence: string
): DeterministicReviewCheck {
  return { id, passed, evidence };
}

function sameArray(left: readonly unknown[], right: readonly unknown[]): boolean {
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
