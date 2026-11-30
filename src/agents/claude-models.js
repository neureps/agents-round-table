// Claude 모델 목록. Claude CLI에는 목록을 내보내는 명령이 없어, 설치된 CLI 실행 파일 안의 정확한 모델 ID를 읽어 계열별 최신 1개를 보인다.
// 읽기는 CLI 버전·파일 크기·수정 시각이 바뀌었을 때만 백그라운드에서 한 번 하고, 요청 처리 경로는 캐시(snapshot)만 본다. 모델 호출 0회.
// 읽지 못하거나 0건이면 고정 목록을 쓴다. 고정 목록: 확인 날짜 2026-11-21, 출처 Anthropic 모델 문서와 Claude Code 2.1.330의 /model 목록.
import { open, realpath, stat } from 'node:fs/promises';
import { findExecutable } from './detect.js';
import { setLatestClaudeIds } from './models.js';
import { CLAUDE_FIXED_IDS } from '../../public/shared/model-names.js';
import { m } from '../../public/i18n/index.js';

export const FAMILIES = Object.freeze(['fable', 'opus', 'sonnet', 'haiku']);
const NAMES = { fable: 'Fable', opus: 'Opus', sonnet: 'Sonnet', haiku: 'Haiku' };
export const FIXED_CHECKED = '2026-11-21';
export const FIXED_IDS = CLAUDE_FIXED_IDS;
const parts = id => { const m = /^claude-[a-z]+-(\d+)(?:-(\d+))?$/.exec(id);return m ? [Number(m[1]), Number(m[2] ?? 0)] : [0, 0]; };
const newer = (a, b) => { const [x, y] = [parts(a), parts(b)];return x[0] - y[0] || x[1] - y[1]; };
const labelOf = (family, id) => { const [major, minor] = parts(id);return `Claude ${NAMES[family]} ${major}${minor ? `.${minor}` : ''}`; };
// 날짜 접미(-20251101)·-fast 같은 꼬리가 붙은 ID는 뒤따르는 글자 검사로 걸러진다.
const ID = /claude-(fable|opus|sonnet|haiku)-(\d{1,2})(?:-(\d{1,2}))?(?![-\w.])/g;

// 실행 파일을 스트리밍으로 훑어 계열별 최고 버전 ID를 모은다(청크 단위라 메모리는 chunk 크기로 묶인다).
export async function scanClaudeIds(file, { chunk = 4 * 1024 * 1024, overlap = 64 } = {}) {
  const best = {}, handle = await open(file, 'r');
  try {
    const buffer = Buffer.alloc(chunk + overlap);let tail = 0, position = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buffer, tail, chunk, position);
      if (!bytesRead) break;
      position += bytesRead;
      const text = buffer.latin1Slice(0, tail + bytesRead);
      const last = bytesRead < chunk;
      for (const m of text.matchAll(ID)) {
        if (!last && m.index + m[0].length > text.length - 40) continue;      // 청크 끝에 걸친 일치는 겹치는 구간에서 다음 청크가 다시 판정한다
        const id = `claude-${m[1]}-${m[2]}${m[3] !== undefined ? `-${m[3]}` : ''}`;
        if (!best[m[1]] || newer(id, best[m[1]]) > 0) best[m[1]] = id;
      }
      const total = tail + bytesRead;tail = Math.min(overlap, total);buffer.copy(buffer, 0, total - tail, total);
    }
    // 파일 크기가 청크의 정확한 배수이면 마지막 읽기가 가장자리 일치를 건너뛴 채 끝난다: 남은 꼬리를 가장자리 생략 없이 다시 검사한다.
    for (const m of buffer.latin1Slice(0, tail).matchAll(ID)) {
      const id = `claude-${m[1]}-${m[2]}${m[3] !== undefined ? `-${m[3]}` : ''}`;
      if (!best[m[1]] || newer(id, best[m[1]]) > 0) best[m[1]] = id;
    }
  } finally { await handle.close(); }
  return best;
}

export class ClaudeModels {
  constructor({ runner, find = findExecutable, scan = scanClaudeIds, now = () => Date.now(), recheckMs = 60000 } = {}) {
    this.runner = runner;this.find = find;this.scan = scan;this.now = now;this.recheckMs = recheckMs;
    this.cache = null;this.key = null;this.lastCheck = 0;this.job = null;
    this.actual = new Map();      // 별칭 → {id, at}: 최근 확인된 실제 ID(전달이 끝날 때 갱신, 요청 처리 경로는 이 표만 본다)
  }
  noteActual(requested, actual, at = this.now()) {
    const asked = requested?.provider === 'claude' ? requested.model : null;
    if (!asked || !/^[a-z]+$/.test(asked) || typeof actual?.model !== 'string') return;
    const cur = this.actual.get(asked);
    if (!cur || at >= cur.at) this.actual.set(asked, { id: actual.model, at });
  }
  // 저장된 전달 기록에서 표를 처음부터 다시 채운다(시작할 때, 프로젝트를 지운 뒤).
  rebuild(deliveries) {
    this.actual.clear();
    for (const d of deliveries) this.noteActual(d.requestedModel, d.actualModel, d.finishedAt || 0);
  }
  actualIds() { return Object.fromEntries([...this.actual].map(([k, v]) => [k, v.id])); }
  fixed(failed = false) {
    return { status: 'fixed', source: 'fixed', checkedAt: FIXED_CHECKED, failed, version: null, ids: { ...FIXED_IDS } };
  }
  // 요청 처리 경로용: 캐시만 본다. 아직 읽지 않았으면 고정 목록.
  snapshot() { return this.cache || this.fixed(false); }
  // 백그라운드 갱신: 키(버전·크기·mtime)가 같으면 다시 읽지 않는다. 호출해도 기다릴 필요 없다.
  refresh({ force = false } = {}) {
    if (this.job) return this.job;
    if (!force && this.now() - this.lastCheck < this.recheckMs) return Promise.resolve(this.snapshot());
    this.lastCheck = this.now();
    this.job = this.#read().catch(() => { this.cache = this.fixed(true);return this.cache; }).finally(() => { this.job = null; });
    return this.job;
  }
  async #read() {
    const found = await this.find('claude');
    if (!found) { this.key = null;this.cache = this.fixed(true);setLatestClaudeIds(null);return this.cache; }
    const file = await realpath(found), info = await stat(file);
    const out = await this.runner('claude', ['--version'], { timeoutMs: 5000, maxBytes: 10000 }).catch(() => null);
    const version = out?.code === 0 ? out.stdout.trim().split(/\s+/)[0] : null;
    const key = `${version}|${info.size}|${info.mtimeMs}`;
    if (key === this.key && this.cache?.status === 'cli') return this.cache;
    const best = await this.scan(file);
    const ids = {};
    for (const family of FAMILIES) ids[family] = best[family] && newer(best[family], FIXED_IDS[family]) > 0 ? best[family] : FIXED_IDS[family];   // 고정 목록보다 낮으면 무시(회귀 방지)
    if (!Object.keys(best).length) { this.key = null;this.cache = this.fixed(true);setLatestClaudeIds(null);return this.cache; }      // 실패 뒤에는 키를 남기지 않아 다음 점검에서 다시 읽는다
    this.key = key;
    this.cache = { status: 'cli', source: 'cli', checkedAt: new Date(this.now()).toISOString().slice(0, 10), failed: false, version, ids };
    setLatestClaudeIds(ids);      // 기본값(modelDefaults)이 이 계열별 최신 ID를 따라간다
    return this.cache;
  }
}

// 화면용 카탈로그 항목. 목록에는 계열별 최신 정확한 ID만 사람이 읽는 이름(Opus 5.5)으로 담고, 별칭(fable·opus…)은 뺀다.
// aliasActual: {별칭 → 최근 확인된 실제 ID}(실제 전달 기록에서 모은 값, 화면 한 줄에 이름으로 보인다). ids: 계열별 최신 ID(기본값을 이것으로 바꾸는 데 쓴다).
export function claudeModelList(snapshot, actual = {}) {
  const models = FAMILIES.map(family => ({ id: snapshot.ids[family], label: labelOf(family, snapshot.ids[family]).replace(/^Claude /, '') }));
  const origin = snapshot.status === 'cli' ? m('srvagents.model.claudeFromCli', snapshot.version ? ` · ${snapshot.version}` : '', String(snapshot.checkedAt)) : m('srvagents.model.claudeFixed', String(snapshot.checkedAt));
  return { models, ids: { ...snapshot.ids }, aliasActual: { ...actual }, source: snapshot.source, origin: String(origin), originMsg: origin, failed: snapshot.failed === true, checkedAt: snapshot.checkedAt, cliVersion: snapshot.version };
}
