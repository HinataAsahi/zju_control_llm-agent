import { fromJsonSchema, McpServer, type JsonSchemaType } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { loadApprovedGeneratedBundle } from '../generation/approved-bundle.js';
import type { GeneratedToolBundle } from '../generation/materializer.js';
import { loadConfig, type AppConfig } from './config.js';
import { createGeneratedToolHandler } from './generated-tool.js';
import { verifyJqExecutable } from './jq-executor.js';
import { jqQueryInputSchema, jqQueryOutputSchema } from './jq-schema.js';
import { createJqToolHandler } from './jq-tool.js';

export function createServer(
  config: AppConfig,
  generatedBundle?: GeneratedToolBundle
): McpServer {
  const server = new McpServer({ name: 'jq-mcp-server', version: '0.1.0' });
  const toolMode = config.toolMode ?? (generatedBundle ? 'both' : 'baseline');
  if (toolMode !== 'generated') {
    server.registerTool('jq_query', {
      description: 'Run one jq filter against inline JSON or an allowed task file.',
      inputSchema: jqQueryInputSchema,
      outputSchema: jqQueryOutputSchema
    }, createJqToolHandler(config));
  }
  if (toolMode !== 'baseline') {
    if (!generatedBundle) throw new Error(`Tool mode ${toolMode} requires an approved generated bundle.`);
    server.registerTool(generatedBundle.tool.name, {
      description: generatedBundle.tool.description,
      inputSchema: fromJsonSchema(generatedBundle.inputSchema as JsonSchemaType),
      outputSchema: fromJsonSchema(generatedBundle.outputSchema as JsonSchemaType)
    }, createGeneratedToolHandler(config, generatedBundle));
  }
  return server;
}

export async function main(argv = process.argv.slice(2)): Promise<void> {
  const config = await loadConfig(argv);
  const installedVersion = await verifyJqExecutable(config.jqExecutable);
  const generatedBundle = config.toolMode !== 'baseline' && config.generationRoot
    ? await loadApprovedGeneratedBundle(config.generationRoot)
    : undefined;
  if (
    generatedBundle
    && installedVersion !== `${generatedBundle.execution.cliName}-${generatedBundle.execution.cliVersion}`
  ) {
    throw new Error('Installed CLI version does not match the approved generated bundle.');
  }
  const transport = new StdioServerTransport();
  const server = createServer(config, generatedBundle);
  await server.connect(transport);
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
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'Unable to start jq MCP server.';
    console.error(message);
    process.exitCode = 1;
  });
}
