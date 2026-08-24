import { artifactHash } from './hash.js';
import type { ToolProfile } from './profile.js';
import type { CliIr } from './schema.js';

type JsonSchema = Record<string, unknown>;

export const MAX_SOURCE_PATH_LENGTH = 4096;
export const ROOT_RELATIVE_PATH_PATTERN = '^(?!/)(?!\\.\\.(?:/|$))(?!.*\\/\\.\\.(?:\\/|$)).+$';

export interface GeneratedToolBundle {
  schemaVersion: 1;
  tool: { name: string; description: string };
  inputSchema: {
    type: 'object';
    properties: Record<string, JsonSchema>;
    required: string[];
    additionalProperties: false;
  };
  outputSchema: JsonSchema;
  execution: {
    schemaVersion: 1;
    cliName: string;
    cliVersion: string;
    irHash: string;
    profileHash: string;
    executable?: never;
    shell: false;
    hardening: { isolatedModuleSearch: true };
    fixedArgv: string[];
    argv: ToolProfile['bindings']['argv'];
    stdin: ToolProfile['bindings']['stdin'];
    output: ToolProfile['output'];
    limits: ToolProfile['limits'];
  };
}

export function materializeToolBundle(ir: CliIr, profile: ToolProfile): GeneratedToolBundle {
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const field of profile.inputFields) {
    properties[field.name] = field.shape.type === 'string'
      ? {
          type: 'string',
          description: field.description,
          minLength: field.shape.minLength,
          'x-maxUtf8Bytes': field.shape.maxUtf8Bytes
        }
      : jsonSourceSchema(field.description, field.shape.allowInline, field.shape.allowFile);
    if (field.required) required.push(field.name);
  }
  const fixedArgv = profile.bindings.fixedOptions.map(optionId => {
    const option = ir.options.find(candidate => candidate.id === optionId);
    if (!option) throw new Error(`Unable to materialize missing option ${optionId}.`);
    return option.names.find(name => name.startsWith('--') && name !== '--') ?? option.names[0]!;
  });
  fixedArgv.push('--');

  return {
    schemaVersion: 1,
    tool: { ...profile.tool },
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    outputSchema: generatedOutputSchema(),
    execution: {
      schemaVersion: 1,
      cliName: ir.cliName,
      cliVersion: ir.version,
      irHash: artifactHash(ir),
      profileHash: artifactHash(profile),
      shell: false,
      hardening: { isolatedModuleSearch: true },
      fixedArgv,
      argv: [...profile.bindings.argv].sort((left, right) => left.position - right.position),
      stdin: { ...profile.bindings.stdin },
      output: { ...profile.output },
      limits: { ...profile.limits }
    }
  };
}

function jsonSourceSchema(description: string, allowInline: boolean, allowFile: boolean): JsonSchema {
  const variants: JsonSchema[] = [];
  if (allowInline) {
    variants.push({
      type: 'object',
      properties: {
        type: { const: 'inline' },
        data: {
          type: ['object', 'array', 'string', 'number', 'boolean', 'null'],
          description: 'The JSON value to query.'
        }
      },
      required: ['type', 'data'],
      additionalProperties: false
    });
  }
  if (allowFile) {
    variants.push({
      type: 'object',
      properties: {
        type: { const: 'file' },
        path: {
          type: 'string',
          minLength: 1,
          maxLength: MAX_SOURCE_PATH_LENGTH,
          'x-maxUtf8Bytes': MAX_SOURCE_PATH_LENGTH,
          pattern: ROOT_RELATIVE_PATH_PATTERN,
          description: 'A trusted-root-relative path that does not start with / or contain .. segments.'
        }
      },
      required: ['type', 'path'],
      additionalProperties: false
    });
  }
  return {
    description: `${description} Inline data must be a JSON value. File paths are relative to the trusted root and must not start with / or contain .. segments.`,
    oneOf: variants,
    discriminator: { propertyName: 'type' }
  };
}

function generatedOutputSchema(): JsonSchema {
  return {
    oneOf: [
      {
        type: 'object',
        properties: {
          ok: { const: true },
          values: { type: 'array', items: {} },
          exitCode: { const: 0 }
        },
        required: ['ok', 'values', 'exitCode'],
        additionalProperties: false
      },
      {
        type: 'object',
        properties: {
          ok: { const: false },
          error: {
            type: 'object',
            properties: {
              code: {
                enum: [
                  'INVALID_INPUT', 'PATH_NOT_ALLOWED', 'FILE_NOT_FOUND', 'INPUT_TOO_LARGE',
                  'JQ_SYNTAX_ERROR', 'JQ_RUNTIME_ERROR', 'CLI_EXIT', 'TIMEOUT',
                  'OUTPUT_LIMIT', 'INVALID_OUTPUT', 'INTERNAL_ERROR'
                ]
              },
              message: { type: 'string' }
            },
            required: ['code', 'message'],
            additionalProperties: false
          },
          exitCode: { type: ['integer', 'null'] }
        },
        required: ['ok', 'error', 'exitCode'],
        additionalProperties: false
      }
    ],
    discriminator: { propertyName: 'ok' }
  };
}
