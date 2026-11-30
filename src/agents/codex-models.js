import { createHash } from 'node:crypto';
import { CodexAppServer } from './providers/codex-managed.js';
import { authCheck } from './auth.js';
import { check } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

// The key is never exposed: it isolates different environments, including credentials.
function contextKey(cwd, mode, env) {
  return createHash('sha256').update(JSON.stringify([cwd, mode, Object.entries(env).sort(([a], [b]) => a.localeCompare(b))])).digest('hex');
}

export class CodexModels {
  constructor({ authenticate = authCheck, makeServer = options => new CodexAppServer(options), now = Date.now, ttlMs = 15000, timeoutMs = 8000 } = {}) {
    Object.assign(this, { authenticate, makeServer, now, ttlMs, timeoutMs });
    this.cache = new Map();
    this.pending = new Map();
  }
  async list({ cwd, authMode = 'subscription', refresh = false } = {}) {
    const auth = await this.authenticate({ provider: 'codex', cwd, authMode });
    // Subscription credentials can change in an OS keychain without changing env or files.
    // A fresh query avoids sharing a previous account's list across a login change.
    if (authMode !== 'api' || !(auth.env.CODEX_API_KEY || auth.env.OPENAI_API_KEY || auth.env.CODEX_ACCESS_TOKEN))
      return this.fetch({ cwd, authMode, env: auth.env });
    const key = contextKey(cwd, authMode, auth.env);
    const cached = this.cache.get(key);
    if (!refresh && cached && this.now() - cached.at < this.ttlMs) return cached.value;
    if (this.pending.has(key)) return this.pending.get(key);
    const promise = this.fetch({ cwd, authMode, env: auth.env }).then(value => {
      this.cache.set(key, { at: this.now(), value });
      return value;
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }
  async validate(choice, { cwd, authMode = 'subscription' } = {}) {
    if (choice?.provider !== 'codex' || !choice.model) return;
    let result;
    try { result = await this.list({ cwd, authMode, refresh: true }); }
    catch { check(false, m('srvagents.model.codexList'), 409); }
    const found = result.models.find(model => model.id === choice.model);
    check(found, m('srvagents.model.codexMissing'), 409);
    check(!choice.effort || found.efforts.includes(choice.effort), m('srvagents.model.codexEffort'), 409);
  }
  async fetch({ cwd, authMode, env }) {
    const server = this.makeServer({ cwd, authMode, env, timeoutMs: this.timeoutMs });
    let timer;
    try {
      return await Promise.race([this.readPages(server), new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex model list timeout')), this.timeoutMs);
        timer.unref?.();
      })]);
    } finally { clearTimeout(timer); server.close(); }
  }
  async readPages(server) {
      const models = [], seen = new Set();
      let cursor = null;
      do {
        const page = await server.request('model/list', { limit: 100, includeHidden: false, ...(cursor ? { cursor } : {}) });
        if (!Array.isArray(page?.data)) throw new Error('invalid model list');
        for (const item of page.data) {
          if (item.hidden || typeof item.id !== 'string' || !Array.isArray(item.supportedReasoningEfforts)) continue;
          models.push({ id: item.id, label: item.displayName || item.id,
            efforts: item.supportedReasoningEfforts.map(e => e.reasoningEffort).filter(e => typeof e === 'string'),
            defaultEffort: item.defaultReasoningEffort ?? null, isDefault: item.isDefault === true });
        }
        cursor = page.nextCursor || null;
        if (cursor && (seen.has(cursor) || seen.size >= 100)) throw new Error('invalid model list pagination');
        if (cursor) seen.add(cursor);
      } while (cursor);
      return { models, checkedAt: new Date(this.now()).toISOString(), source: 'codex-cli', status: 'ready' };
  }
}
