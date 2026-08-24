import type { AppConfig } from './config.js';
import { executeGeneratedTool } from '../generation/executor.js';
import type { GeneratedToolBundle } from '../generation/materializer.js';

export function createGeneratedToolHandler(
  config: AppConfig,
  bundle: GeneratedToolBundle
) {
  return async (input: unknown) => {
    const output = await executeGeneratedTool({
      bundle,
      executable: config.jqExecutable,
      root: config.root,
      input
    });
    return {
      content: [{ type: 'text' as const, text: JSON.stringify(output) }],
      structuredContent: output,
      ...(!output.ok ? { isError: true as const } : {})
    };
  };
}
