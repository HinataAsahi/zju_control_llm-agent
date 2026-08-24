import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelUsage } from '../../src/agent/model-client.js';
import {
  main,
  runStage3ToolComparison
} from '../../src/experiment/stage3-comparison.js';
import type { Stage2bRecord } from '../../src/experiment/stage2b-record.js';

const usage: ModelUsage = {
  inputTokens: 10,
  cachedInputTokens: 2,
  outputTokens: 3,
  reasoningOutputTokens: 0,
  totalTokens: 13
};

function record(runId: string, status: Stage2bRecord['status'] = 'completed'): Stage2bRecord {
  return {
    version: 1,
    runId,
    startedAt: '2026-08-24T00:00:00.000Z',
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    thinking: 'none',
    sampling: { temperature: 0 },
    taskId: 'T2',
    condition: 'description',
    status,
    taskSuccess: status === 'completed',
    recoverySuccess: null,
    limits: {
      maxTurns: 6, maxToolCalls: 5, requestTimeoutMs: 60_000, totalTimeoutMs: 120_000
    },
    turns: 2,
    toolCalls: 1,
    toolEvents: [],
    usage,
    durationMs: 100
  };
}

test('runs isolated baseline then generated conditions and sums usage', async () => {
  const observed: Array<Record<string, unknown>> = [];
  const written: string[] = [];
  const comparison = await runStage3ToolComparison({
    repositoryRoot: '/tmp/stage3-comparison-test',
    taskId: 'T2',
    apiKey: 'offline-key',
    dependencies: {
      runSmoke: async options => {
        observed.push(options);
        return record(`run-${options.toolMode}`);
      },
      writeRecord: async (_root, value) => {
        written.push(value.runId);
        return `/private/${value.runId}/record.json`;
      }
    }
  });

  assert.deepEqual(observed.map(item => item.toolMode), ['baseline', 'generated']);
  assert.equal(observed[0]?.generationRoot, undefined);
  assert.equal(observed[1]?.generationRoot, '/tmp/stage3-comparison-test');
  assert.deepEqual(written, ['run-baseline', 'run-generated']);
  assert.equal(comparison.status, 'completed');
  assert.equal(comparison.usage.totalTokens, 26);
});

test('stops before the generated paid run after baseline infrastructure failure', async () => {
  let calls = 0;
  const comparison = await runStage3ToolComparison({
    repositoryRoot: '/tmp/stage3-comparison-test',
    taskId: 'T7',
    apiKey: 'offline-key',
    dependencies: {
      runSmoke: async () => {
        calls += 1;
        return { ...record('run-baseline-failed', 'infrastructure-error'), taskId: 'T7' };
      },
      writeRecord: async () => '/private/record.json'
    }
  });

  assert.equal(calls, 1);
  assert.equal(comparison.status, 'stopped');
  assert.equal(comparison.runs.length, 1);
});

test('CLI loads one key and emits the bounded comparison summary', async () => {
  let keyReads = 0;
  let output = '';
  const code = await main(['--task', 'T2'], {
    repositoryRoot: '/tmp/stage3-comparison-test',
    loadApiKey: async () => { keyReads += 1; return 'offline-key'; },
    writeOutput: text => { output += text; },
    dependencies: {
      runSmoke: async options => record(`run-${options.toolMode}`),
      writeRecord: async (_root, value) => `/private/${value.runId}/record.json`
    }
  });

  assert.equal(code, 0);
  assert.equal(keyReads, 1);
  assert.equal(JSON.parse(output).runs.length, 2);
  await assert.rejects(main(['--task', 'T1'], {
    loadApiKey: async () => { throw new Error('must not load'); }
  }), /Expected --task/);
});
