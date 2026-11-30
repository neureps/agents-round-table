import { spawn } from 'node:child_process';
import net from 'node:net';
import { mkdir, chmod, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { authEnvironment } from '../auth.js';
import { check, hash } from '../../core/util.js';
import { m } from '../../../public/i18n/index.js';

const failure = msg => Object.assign(new Error(String(msg)), { msg });

export function hostRequest(endpoint, input, timeoutMs = 5000, beforeDispatch = null) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(endpoint);
    let buffer = '', settled = false;
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      error ? reject(error) : resolve(value);
    };
    socket.setTimeout(timeoutMs, () => finish(failure(m('srvagents.claudeHost.timeout'))));
    socket.on('error', error => finish(error));
    socket.on('connect', () => {try {beforeDispatch?.();socket.write(JSON.stringify(input) + '\n');}catch(error){finish(error);}});
    socket.on('end', () => finish(failure(m('srvagents.claudeHost.ended'))));
    socket.on('data', data => {
      buffer += data;
      if (buffer.length > 32000) {
        finish(failure(m('srvagents.claudeHost.tooLarge')));
        return;
      }
      if (!buffer.includes('\n')) return;
      try {
        const result = JSON.parse(buffer.split('\n')[0]);
        check(!result.error, result.error);
        finish(null, result);
      } catch (error) {
        finish(error);
      }
    });
  });
}
export class ClaudeHost {
  constructor(session, { platform = process.platform } = {}) {
    check(platform !== 'win32', m('srvagents.claudeHost.noWindows'));
    const root = path.join(os.tmpdir(), `roundtable-claude-${process.getuid()}`);
    this.root = root;
    this.session = session;
    this.nativeId = session.nativeId || session.requestedId;
    this.key = hash(`${session.cwd}:${this.nativeId}`).slice(0, 24);
    this.endpoint = path.join(root, `${this.key}.sock`);
  }
  async status() {
    const status = await hostRequest(this.endpoint, { op: 'status' });
    check(status.nativeId === this.nativeId && status.cwd === this.session.cwd, m('srvagents.claudeHost.wrongSession'));
    return status;
  }
  async open(args) {
    try {
      await this.status();
      return { reused: true };
    }
    catch (error) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(error.code)) throw error;
    }
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    await chmod(this.root, 0o700);
    const env = authEnvironment('subscription');
    const config = path.join(this.root, `${this.key}.json`);
    await writeFile(
      config,
      JSON.stringify({
        socket: this.endpoint,
        cwd: this.session.cwd,
        nativeId: this.nativeId,
        args,
        clearEnv: Object.keys(env).filter(key => env[key] === '')
      }),
      { mode: 0o600 }
    );
    const script = fileURLToPath(new URL('../../../scripts/claude-host.py', import.meta.url));
    if (process.platform === 'linux') {
      const options = [
        '--user',
        '--collect',
        '--quiet',
        `--unit=roundtable-claude-${this.key}`,
        '--property=UMask=0077',
        '--property=TimeoutStopSec=15',
        `--setenv=PATH=${env.PATH}`
      ];
      if (env.CLAUDE_CONFIG_DIR) options.push(`--setenv=CLAUDE_CONFIG_DIR=${env.CLAUDE_CONFIG_DIR}`);
      await new Promise((resolve, reject) => {
        const child = spawn('systemd-run', [...options, 'python3', script, config], { env, stdio: 'ignore' });
        child.on('error', reject);
        child.on('exit', code => code === 0 ? resolve() : reject(failure(m('srvagents.claudeHost.systemd'))));
      });
    } else {
      const child = spawn('python3', [script, config], { env, detached: true, stdio: 'ignore' });
      child.on('error', () => {});
      child.unref();
    }
    const deadline = Date.now() + 10000;
    while (Date.now() < deadline) {
      try {
        await this.status();
        return { reused: false };
      } catch (error) {
        if (!['ENOENT','ECONNREFUSED'].includes(error.code)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw failure(m('srvagents.claudeHost.notStarted'));
  }
  send(id, prompt, {beforeDispatch=null}={}) { return hostRequest(this.endpoint, { op: 'prompt', id, prompt },5000,beforeDispatch); }
}
