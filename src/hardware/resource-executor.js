import { check, text } from '../core/util.js';
import { m } from '../../public/i18n/index.js';

const prefix = 'resource-execution-v1:';
const terminal = new Set(['completed', 'failed']);
function json(value) {
  check(value !== undefined, m('srvdevices.executor.needInput'));
  const encoded = JSON.stringify(value);
  check(encoded && encoded.length <= 65536, m('srvdevices.executor.inputLimit'));
  return JSON.parse(encoded);
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') return Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])]));
  return value;
}

// Trusted internal boundary, not a model-callable command runner. The caller
// must authenticate and authorize the reservation before invoking run().
// Registry code owns validation, execution and independent completion checks.
export class ResourceExecutor {
  constructor(store, { registry = new Map(), now = Date.now } = {}) {
    this.store = store;
    this.now = now;
    this.registry = new Map(registry);
    for (const [name, backend] of this.registry) {
      text(name, 'executorId', 200);
      check(['validate', 'execute', 'inspect'].every(k => typeof backend?.[k] === 'function'), m('srvdevices.executor.contract'));
      this.registry.set(
        name,
        Object.freeze({ validate: backend.validate.bind(backend), execute: backend.execute.bind(backend), inspect: backend.inspect.bind(backend) })
      );
    }
  }
  get(executionId) { return this.store.get('meta', prefix + text(executionId, 'executionId', 200)); }
  save(record, state, extra = {}) {
    const next = { ...record, ...extra, state, updatedAt: this.now() };
    this.store.put('meta', next);
    this.store.event(
      'resource.execution.' + state,
      { executionId: next.executionId, reservationId: next.reservationId, executorId: next.executorId },
      next.updatedAt
    );
    return next;
  }
  async run({ executionId, executorId, reservationId, input }) {
    executionId = text(executionId, 'executionId', 200);
    executorId = text(executorId, 'executorId', 200);
    reservationId = text(reservationId, 'reservationId', 200);
    const backend = this.registry.get(executorId);
    check(backend, m('srvdevices.executor.missing'), 409);
    input = json(input);
    const binding = JSON.stringify(canonical({ executorId, reservationId, input }));
    const claim = this.store.transaction(() => {
      const previous = this.get(executionId);
      if (previous) {
        check(previous.binding === binding, m('srvdevices.executor.sameId'), 409);
        return { record: previous, shouldStart: false };
      }
      const validated = backend.validate(json(input));
      check(!validated?.then, m('srvdevices.executor.syncValidate'));
      const record = this.save(
        { id: prefix + executionId, executionId, executorId, reservationId, binding, input: json(validated), createdAt: this.now() },
        'start_intent'
      );
      return { record, shouldStart: true };
    });
    if (!claim.shouldStart) return claim;
    const record = this.store.transaction(() => {
      const current = this.get(executionId);
      check(current.state === 'start_intent', m('srvdevices.executor.intentChanged'), 409);
      return this.save(current, 'running');
    });
    try {
      await backend.execute(json(record));
    }
    catch {
      // A thrown error does not prove a spawned worker stopped. Never release
      // the reservation or retry execution based on an exception alone.
      return { record: this.uncertain(executionId), shouldStart: true };
    }
    return { record: await this.inspect(executionId), shouldStart: true };
  }
  uncertain(executionId) {
    return this.store.transaction(() => {
      const record = this.get(executionId);
      return terminal.has(record.state) ? record : this.save(record, 'uncertain');
    });
  }
  async inspect(executionId) {
    executionId = text(executionId, 'executionId', 200);
    const record = this.get(executionId);
    check(record, m('srvdevices.executor.noRecord'), 404);
    if (terminal.has(record.state)) return record;
    const backend = this.registry.get(record.executorId);
    if (!backend) return this.uncertain(executionId);
    let verification;
    try {
      verification = await backend.inspect(json(record));
    }
    catch {
      return this.uncertain(executionId);
    }
    return this.store.transaction(() => {
      const current = this.get(executionId);
      if (terminal.has(current.state)) return current;
      if (
        verification?.executionId !== executionId
          || !terminal.has(verification.state)
          || typeof verification.evidence !== 'string'
          || !verification.evidence.trim()
          || verification.evidence.length > 2000
      )
        return this.save(current, 'uncertain');
      return this.save(
        current,
        verification.state,
        { verification: { executionId, state: verification.state, evidence: verification.evidence, verifiedAt: this.now() } }
      );
    });
  }
  // Call once on exclusive service startup, before accepting requests. It does
  // not invoke a backend or claim that an interrupted worker has stopped.
  recover() {
    return this.store.transaction(() => this.store.all('meta').filter(
      r => r.id.startsWith(prefix) && ['start_intent', 'running'].includes(r.state)
    ).map(r => this.save(r, 'uncertain')));
  }
}

// Explicit opt-in fixture: no process, shell, GPU, model or background work.
export function virtualNoLoadExecutor(store) {
  const key = executionId => 'virtual-no-load-verification-v1:' + executionId;
  return {
    validate(input) {
      check(input && typeof input === 'object' && !Array.isArray(input) && Object.keys(input).length === 0, m('srvdevices.executor.emptyInput'));
      return {};
    },
    async execute(record) {
      store.transaction(() => {
        if (!store.get('meta', key(record.executionId)))
          store.put(
            'meta',
            {
              id: key(record.executionId),
              executionId: record.executionId,
              state: 'completed',
              evidence: 'Virtual no-load operation completed; no hardware work performed.'
            }
          );
      });
    },
    async inspect(record) { return store.get('meta', key(record.executionId)) || { executionId: record.executionId, state: 'unknown' }; },
  };
}
