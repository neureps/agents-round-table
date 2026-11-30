import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { statfs } from 'node:fs/promises';

const execute = promisify(execFile);
// Read-only inventory; no ML imports, workloads, device initialization or sudo.
export async function hardwareInventory({ run = execute, platform = process.platform, storagePath = process.cwd() } = {}) {
  const cpus = os.cpus();
  const common = { os: platform, architecture: os.arch() };
  const resources = [
    { localId: 'cpu', kind: 'cpu', name: 'CPU', details: { ...common, model: cpus[0]?.model || 'Unknown', cores: cpus.length || 1 } },
    { localId: 'memory', kind: 'memory', name: 'System memory', details: { ...common, memoryBytes: os.totalmem() } }
  ];
  const observations = { at: Date.now(), freeMemoryBytes: os.freemem(), loadAverage: os.loadavg(), gpuInventory: 'unavailable' };
  try {
    const fs = await statfs(storagePath);
    resources.push({ localId: 'workspace-storage', kind: 'storage', name: 'Workspace storage', details: { capacityBytes: fs.blocks * fs.bsize } });
    observations.freeStorageBytes = fs.bavail * fs.bsize;
  } catch {
    observations.freeStorageBytes = null;
  }
  const options = { timeout: 5000, maxBuffer: 1024 * 1024, windowsHide: true };
  try {
    if (platform === 'darwin') {
      const { stdout } = await run('/usr/sbin/system_profiler', ['SPDisplaysDataType', '-json'], options);
      const devices = JSON.parse(stdout).SPDisplaysDataType;
      if (!Array.isArray(devices)) throw new Error('Invalid display inventory');
      devices.forEach((gpu, index) => resources.push({
        localId: `gpu-${index}`,
        kind: 'gpu',
        name: gpu.sppci_model || gpu._name || `GPU ${index}`,
        details: { ...common, model: gpu.sppci_model || gpu._name || 'Unknown', backend: 'metal' }
      }));
      observations.gpuInventory = 'observed';
    } else {
      let result;
      const args = ['--query-gpu=uuid,name,memory.total,memory.used,utilization.gpu', '--format=csv,noheader,nounits'];
      try {
        result = await run('nvidia-smi', args, options);
      }
      catch (error) {
        if (platform !== 'linux' || !os.release().toLowerCase().includes('microsoft')) throw error;
        result = await run('/usr/lib/wsl/lib/nvidia-smi', args, options);
      }
      observations.gpus = [];
      for (const line of result.stdout.trim().split('\n').filter(Boolean)) {
        const [uuid, model, total, used, utilization] = line.split(',').map(v => v.trim());
        if (!uuid?.startsWith('GPU-') || !model || !(Number(total) > 0)) throw new Error('Invalid GPU inventory');
        resources.push({
          localId: uuid,
          kind: 'gpu',
          name: model,
          details: { ...common, model, vendor: 'NVIDIA', backend: 'cuda', memoryBytes: Math.round(Number(total) * 1048576) }
        });
        observations.gpus.push({
          localId: uuid,
          usedMemoryBytes: Number.isFinite(Number(used)) ? Math.round(Number(used) * 1048576) : null,
          utilizationPercent: Number.isFinite(Number(utilization)) ? Number(utilization) : null
        });
      }
      observations.gpuInventory = 'observed';
    }
  } catch {
    observations.gpuInventory = 'unavailable';
  }
  return { resources, observations };
}
