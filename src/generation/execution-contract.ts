import { Buffer } from 'node:buffer';

export function buildGeneratedArgv(
  fixedArgv: readonly string[],
  boundArgv: readonly string[],
  moduleRoot: string,
  isolatedModuleSearch: boolean
): string[] {
  const endOfOptionsCount = fixedArgv.filter(argument => argument === '--').length;
  if (endOfOptionsCount !== 1 || fixedArgv.at(-1) !== '--' || !isolatedModuleSearch) {
    throw new Error('Generated argv contract is invalid.');
  }
  const fixedOptions = fixedArgv.filter(argument => argument !== '--');
  return [...fixedOptions, '--library-path', moduleRoot, '--', ...boundArgv];
}

export function appendBoundedOutputChunk(
  chunks: Buffer[],
  currentBytes: number,
  chunk: Buffer,
  limitBytes: number
): number | undefined {
  if (chunk.byteLength > limitBytes - currentBytes) return undefined;
  chunks.push(chunk);
  return currentBytes + chunk.byteLength;
}
