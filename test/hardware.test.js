import test from 'node:test';
import assert from 'node:assert/strict';
import { hardwareInventory } from '../src/hardware/hardware.js';

test('NVIDIA inventory reads capacities without invoking a workload', async () => {
  const calls = [];
  const result = await hardwareInventory({ platform: 'linux', run: async (...args) => { calls.push(args); return { stdout: 'GPU-test, Test GPU, 16384, 512, 5\n' }; } });
  assert.equal(calls.length, 1); assert.equal(calls[0][0], 'nvidia-smi');
  assert.match(calls[0][1][0], /^--query-gpu=/);
  assert.equal(result.resources.find(r => r.kind === 'gpu').details.memoryBytes, 17179869184);
  assert.equal(result.observations.gpus[0].utilizationPercent, 5);
});
test('Mac unified memory is not invented as dedicated GPU VRAM', async () => {
  const result = await hardwareInventory({ platform: 'darwin', run: async () => ({ stdout: JSON.stringify({ SPDisplaysDataType: [{ sppci_model: 'Test Apple GPU' }] }) }) });
  const gpu = result.resources.find(r => r.kind === 'gpu');
  assert.equal(gpu.name, 'Test Apple GPU'); assert.equal(gpu.details.memoryBytes, undefined);
  assert.ok(result.resources.find(r => r.kind === 'memory').details.memoryBytes > 0);
});
test('unavailable GPU inventory is explicit, never a fabricated zero-device success', async () => {
  const result = await hardwareInventory({ platform: 'darwin', run: async () => { throw new Error('unavailable'); } });
  assert.equal(result.observations.gpuInventory, 'unavailable');
  assert.equal(result.resources.filter(r => r.kind === 'gpu').length, 0);
});
