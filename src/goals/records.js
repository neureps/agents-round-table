// WO-15 프로젝트 기록 한곳에: <데이터 폴더>/projects/<id>/ 아래에 결정(decisions.md)·전달(deliveries/)·README.md를 사본으로 남긴다.
// 정본은 SQLite이고 이 파일들은 "있으면 좋은 사본"이다: 모든 쓰기는 한 래퍼를 지나며 실패는 삼키고 이벤트와 README 한 줄로만 알린다(목표·전달은 멈추지 않는다).
// 알려진 한계: 폴더 검사(lstat)와 쓰기 사이에는 아주 짧은 틈이 있다(같은 사용자의 다른 프로그램이 그 사이에 폴더를 바꾸는 경우). 파일은 O_NOFOLLOW와 연 핸들 검사를 쓴다.
// 첨부를 지워도 이미 남은 전달·결정 사본에는 그 내용이 남는다(사본은 지우는 시점의 기록이 아니라 그때의 기록이다).
// 쓰기 규칙: 0600/0700, 프로젝트 폴더와 하위 폴더는 심볼릭 링크를 따라가지 않고 거절, 본문은 maskSecrets, 파일 이름은 서버가 정한 id만, 오래된 파일은 지우지 않는다(용량에 닿으면 새 기록을 생략).
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { maskSecrets } from '../core/diagnostics.js';
import { writePrivateFile } from '../core/private-files.js';
import { check } from '../core/util.js';
import { autopilotStage } from './autopilot.js';
import { oneLine } from '../core/text.js';
import { m } from '../../public/i18n/index.js';
import { inEnglish, projectText, storedText } from '../core/reply-language.js';

export const RECORDS = Object.freeze({ deliveryBytes: 1024 * 1024, softBytes: 500 * 1024 * 1024, readmeDebounceMs: 1000, scanTtlMs: 60000,
  readmeMaxBytes: 1024 * 1024 });
export const README_START = '<!-- roundtable:auto:start -->';
export const README_END = '<!-- roundtable:auto:end -->';
const SAFE_ID = /^[A-Za-z0-9-]{1,80}$/;
const ACTIVE = new Set(['queued', 'claimed', 'running', 'waiting_for_binding']);
const VALUELESS = new Set(['access', 'approval', 'approvalgroup', 'permission']);      // 접근·실행 허가는 값(별칭·명령)을 적지 않고 종류와 ID만 적는다
// 마스킹 전에 자른다(정규식이 아주 긴 한 덩어리 글에서 느려지는 것을 막고, 파일 크기 상한도 지킨다).
const FIELD_CHARS = 300000;
// 여유분(20%)을 더 남기고 자른 뒤 마스킹하고 다시 자른다: 절단 경계에 걸린 비밀의 앞부분이 마스킹 없이 남지 않게 한다.
const field = (value, project = null) => {
  const text = String(value ?? ''), masked = maskSecrets(text.length > FIELD_CHARS ? text.slice(0, Math.ceil(FIELD_CHARS * 1.2)) : text);
  return masked.length > FIELD_CHARS ? `${masked.slice(0, FIELD_CHARS)}\n\n${projectText(project, '(너무 길어 뒷부분을 생략했습니다)', '(Too long; the rest was left out)')}` : masked;
};
const decisionText=(value,max,project=null)=>{const v=oneLine(value,max);return /(?:https?:|\bssh\b|\b(?:curl|bash|npm|python|git)\b|\s--\S+|[\\/`$]|[;&|])/i.test(v) ? projectText(project,'[민감 내용 생략]','[sensitive content omitted]') : v;};
const stamp = ms => new Date(ms + 9 * 3600 * 1000).toISOString().replace('T', ' ').slice(0, 16);
const KIND_LABEL = { confirm: '결과 확인', approval: '실행 허가', approvalgroup: '실행 허가(묶음)', decision: '결정', uncertain: '불확실한 전달', access: '접근 허용',
  intakegoal: '첫 목표', intakespec: '사양 확정', intakeround: '질문 회차', rolechange: '역할 바꾸기', autocontinue: '자동 진행 계속' };
const KIND_LABEL_EN = { confirm: 'Result confirmation', approval: 'Run approval', approvalgroup: 'Run approvals (group)', decision: 'Decision', uncertain: 'Request with an unknown result', access: 'Access granted',
  intakegoal: 'First goal', intakespec: 'Specification confirmation', intakeround: 'Question round', rolechange: 'Role change', autocontinue: 'Continue Auto-run' };

export const records = {
  // 엔진이 만들어질 때 한 번: 전달·목표의 변경을 듣는다(저장소 트랜잭션 안에서는 목록에 넣기만 하고 파일은 나중에 쓴다).
  initRecords() {
    this.recordQueue = [];
    this.recordChain = Promise.resolve();
    this.recordErrors = new Map();
    this.recordScan = new Map();
    this.pruneStreams?.();      // 대화 항목의 보존 기간(90일)
    this.store.watch(['projects','runs', 'deliveries']);
    this.store.on('change', change => this.recordChange(change));
  },
  recordChange({ table, previous, next }) {
    this.captureDecisionChange({table,previous,next});
    if (!this.dataDir) return;
    if (table === 'deliveries') {
      const ended = next.finishedAt && !ACTIVE.has(next.status) && (!previous || previous.finishedAt !== next.finishedAt || previous.status !== next.status);
      if (ended) {
        const job = { what: 'delivery', delivery: structuredClone(next) };
        this.store.afterCommit(() => this.recordEnqueue(job));
      }
    }
    if (table === 'runs' && next.projectId && previous?.status !== next.status) {
      const projectId = next.projectId;
      this.store.afterCommit(() => this.recordEnqueue({ what: 'readme', projectId }));
    }
  },
  recordEnqueue(job) {
    this.recordQueue.push(job);
    if (this.recordTimer) return;
    this.recordTimer = setImmediate(() => { this.recordTimer = null; this.recordDrain(); });
  },
  recordDrain() {
    const jobs = this.recordQueue.splice(0);
    this.recordChain = this.recordChain.then(async () => {
      for (const job of jobs) {
        if (job.what === 'delivery') await this.recordDelivery(job.delivery);
        else if (job.what === 'readme') this.recordReadmeLater(job.projectId);
      }
    });
    return this.recordChain;
  },
  // 서버를 끌 때: 남은 쓰기와 README를 모두 끝낸다.
  async recordsFlush() {
    if (!this.recordQueue) return;
    this.stopDecisionTimers();      // 결정 기록 내보내기의 타이머는 그 모듈이 끈다
    await this.drainDecisionExports();
    await Promise.all([...(this.decisionChains?.values() || [])]);
    clearTimeout(this.readmeTimer);
    const pending = [...(this.readmePending || [])];
    this.readmePending?.clear();
    await this.recordDrain();
    for (const projectId of pending) await this.refreshReadme(projectId);
  },
  // 모든 기록 쓰기가 지나는 래퍼: 실패는 삼키고 이벤트(경로 없이)와 오류 표시만 남긴다.
  async recordSafely(projectId, what, work) {
    if (!this.dataDir || !SAFE_ID.test(String(projectId ?? ''))) return null;
    try {
      const out = await work();
      if (this.recordErrors.get(projectId)?.what === what) this.recordErrors.delete(projectId);
      return out;
    } catch (error) {
      this.recordErrors.set(projectId, { at: this.now(), what, reason: oneLine(error?.code || error?.message, 80) });
      try { this.store.event('project.records_failed', { projectId, what, code: oneLine(error?.code, 40) }, this.now()); } catch { /* 저장소가 닫혔다 */ }
      return null;
    }
  },
  recordRoot(projectId) {
    check(this.dataDir && SAFE_ID.test(String(projectId)), m('srverrors.records.noFolder'));
    return path.join(this.dataDir, 'projects', projectId);
  },
  // 프로젝트 폴더와 하위 폴더를 만든다. 만들기 전에 각 단계가 심볼릭 링크인지 본다(링크면 거절).
  async recordDir(projectId, ...parts) {
    let current = this.dataDir;
    for (const part of ['projects', projectId, ...parts]) {
      check(/^[A-Za-z0-9._-]{1,100}$/.test(part) && part !== '.' && part !== '..', m('srverrors.records.folderName'));
      current = path.join(current, part);
      await mkdir(current, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error; });
      const info = await lstat(current);
      check(info.isDirectory() && !info.isSymbolicLink(), m('srverrors.records.symlink'), 409);
    }
    return current;
  },
  // 프로젝트 폴더의 현재 크기(바이트). 캐시는 TTL 동안만 쓰고 새로 쓴 양을 더한다. 링크는 따라가지 않는다.
  async recordBytes(projectId, { fresh = false } = {}) {
    const cached = this.recordScan.get(projectId);
    if (!fresh && cached && this.now() - cached.at < RECORDS.scanTtlMs) return cached.bytes;
    const walk = async dir => {
      let total = 0;
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const target = path.join(dir, entry.name);
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) total += await walk(target);
        else if (entry.isFile()) total += (await lstat(target).catch(() => ({ size: 0 }))).size;
      }
      return total;
    };
    const bytes = await walk(this.recordRoot(projectId));
    this.recordScan.set(projectId, { bytes, at: this.now() });
    return bytes;
  },
  // 새 기록을 쓸 수 있는가(프로젝트 폴더 소프트 상한). 닿으면 생략하고 알린다(지우지 않는다).
  async recordRoom(projectId, bytes) {
    const used = await this.recordBytes(projectId);
    if (used + bytes > (this.recordSoftBytes ?? RECORDS.softBytes)) {
      if (!this.recordErrors.get(projectId)) this.recordErrors.set(projectId, { at: this.now(), what: 'capacity', reason: '기록 폴더가 용량 상한에 닿아 새 기록을 생략합니다' });
      return false;
    }
    this.recordScan.get(projectId).bytes += bytes;
    return true;
  },
  async recordWrite(projectId, parts, name, text) {
    const body = Buffer.byteLength(text) > RECORDS.deliveryBytes ? `${text.slice(0, RECORDS.deliveryBytes / 4)}\n\n${projectText(this.store.get('projects', projectId), '(1MB를 넘어 뒷부분을 생략했습니다)', '(Over 1 MB; the rest was left out)')}\n` : text;
    if (!(await this.recordRoom(projectId, Buffer.byteLength(body)))) return false;
    const dir = await this.recordDir(projectId, ...parts);
    await writePrivateFile(path.join(dir, name), body);
    return true;
  },

  // 전달 하나가 끝났을 때: 요청·회신 전문(마스킹)과 머리말. 파일 이름은 전달 id.
  async recordDelivery(delivery) {
    if (!SAFE_ID.test(String(delivery.id))) return null;      // 파일 이름은 서버가 정한 id만 쓴다
    const run = typeof delivery.runId === 'string' ? this.store.get('runs', delivery.runId) : null, projectId = delivery.projectId || run?.projectId;
    const project = projectId ? this.store.get('projects', projectId) : null, say = (korean, english) => projectText(project, korean, english), none = say('(없음)', '(none)');
    const body = [`# ${say('전달', 'Request')} ${delivery.id}`, '', `- ${say('종류', 'Kind')}: ${delivery.kind}`, `- ${say('상태', 'Status')}: ${delivery.status}`, `- ${say('세션', 'Session')}: ${delivery.sessionId ?? ''}`,
      `- ${say('목표', 'Goal')}: ${delivery.runId ?? say('(접수)', '(setup)')}`, `- ${say('끝난 때', 'Finished')}: ${stamp(delivery.finishedAt)} KST`,
      `- ${say('사용량', 'Usage')}: ${delivery.usage ? oneLine(JSON.stringify(delivery.usage), 300) : none}`, delivery.reason ? `- ${say('이유', 'Reason')}: ${oneLine(storedText(project, delivery, 'reason'), 300)}` : '', '',
      say('## 요청', '## Sent'), '', field(delivery.body, project), '', say('## 회신', '## Reply'), '', field(delivery.result ?? none, project), '',
      ...this.streamSection(delivery.id, project)].filter(line => line !== null).join('\n');
    const done = await this.recordSafely(projectId, 'delivery', () => this.recordWrite(projectId, ['deliveries'], `${delivery.id}.md`, body));
    if (done) this.recordReadmeLater(projectId);
    return done;
  },
  // 현황창의 대화 항목(이미 마스킹·절단된 저장분)을 시간순 목록으로. 없으면 절 자체를 쓰지 않는다. 파일 상한(1MB)은 recordWrite가 지킨다.
  streamSection(deliveryId, project = null) {
    let rows = [];
    try { rows = this.store.streamSince(deliveryId, 0, 500); } catch { return []; }
    const say = (korean, english) => projectText(project, korean, english), text = entry => storedText(project, entry, 'text');
    const lines = rows.map(({ entry }) => {
      if (entry.type === 'text') return `- ${say('글', 'Text')}: ${entry.text.replace(/\n+/g, ' ⏎ ')}`;
      if (entry.type === 'tool') return `- ${say('도구', 'Tool')} ${entry.tool}${entry.target ? `: ${entry.target}` : ''}`;
      if (entry.type === 'tool_result') return entry.code === undefined ? null : `  - ${say('종료', 'Exit')} ${entry.code}`;      // 도구 출력은 파일에 넣지 않는다(마스킹이 모든 비밀 모양을 알지 못한다)
      if (entry.type === 'approval') return `- ${say('승인 대기', 'Waiting for approval')}: ${text(entry)}`;
      return entry.type === 'omitted' ? `- ${text(entry)}` : null;
    }).filter(Boolean);
    return lines.length ? [say('## 대화 기록', '## Conversation record'), '', ...lines, ''] : [];
  },
  // 결정함에서 사용자가 한 결정(또는 자동 진행의 자동 결정)을 시간순으로 한 줄 덧붙인다. 접근·실행 허가는 값 없이 종류와 ID만.
  async recordDecision(item, option, { by = 'local', note } = {}) {
    const projectId = item.projectId || (item.runId ? this.store.get('runs', item.runId)?.projectId : null);
    const project = projectId ? this.store.get('projects', projectId) : null, say = (korean, english) => projectText(project, korean, english);
    const chosen = item.options?.find(o => o.id === option), label = chosen?.label ?? option;
    if (projectId) this.store.event('project.decision', { projectId, kind: item.kind, label: decisionText(label, 40), by }, this.now());      // 활동 목록용: 값은 없다
    const target = VALUELESS.has(item.kind) ? `ID ${oneLine(item.grantId || item.id, 60)}` : decisionText(storedText(project, item, 'title') || storedText(project, item, 'summary') || storedText(project, item, 'detail'), 120, project);
    const extra = note && !VALUELESS.has(item.kind) ? ` · ${say('메모', 'Note')}: ${decisionText(note, 120, project)}` : '';
    const labels = say(KIND_LABEL, KIND_LABEL_EN), who = inEnglish(project) ? String(by).replace('(대화)', ' (chat)') : by;
    return this.recordDecisionLine(projectId,
      `${stamp(this.now())} · ${labels[item.kind] || item.kind} · ${decisionText(inEnglish(project) && chosen ? storedText(project, chosen, 'label') : label, 40, project)} · ${who} · ${target}${extra}`);
  },
  // 자동 진행의 자동 결정과 모드 전환·멈춤(누가: auto/local/public/voice)을 같은 파일에 남긴다. 값은 적지 않는다.
  recordAuto(project, step, by) {
    return this.recordDecisionLine(project.id, `${stamp(this.now())} · ${projectText(project, '자동 진행', 'Auto-run')} · ${decisionText(step, 60, project)} · ${oneLine(by, 20)} · ${decisionText(project.name, 60, project)}`);
  },
  // 자동 진행이 첫 목표 후보를 승인해 시작한 결정(누가: auto)도 결정 줄로 남긴다.
  recordAutoGoalStart(project, goal) {
    return this.recordDecisionLine(project.id, `${stamp(this.now())} · ${projectText(project, '첫 목표 · 이 목표 시작', 'First goal · Start this goal')} · auto · ${decisionText(goal?.title, 120, project)}`);
  },
  recordDecisionLine(projectId, line) {
    const write=()=>this.recordSafely(projectId, 'decision', async () => {
      if(this.decisionDeleting?.has(projectId) || !this.store.get('projects',projectId))return false;
      if (!(await this.recordRoom(projectId, Buffer.byteLength(line) + 4))) return false;
      const dir = await this.recordDir(projectId), file = path.join(dir, 'decisions.md');
      const handle = await open(file, constants.O_WRONLY | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        0o600);      // FIFO를 열다 멈추지 않는다
      try {
        const info = await handle.stat();      // 연 핸들로 본다: 일반 파일이고 다른 이름(하드 링크)이 없을 때만 쓴다(바깥 파일에 덧붙지 않게)
        check(info.isFile() && info.nlink === 1, m('srverrors.records.decisionFile'), 409);
        if (info.size === 0) await handle.writeFile(projectText(this.store.get('projects', projectId), '# 결정 기록\n\n시간(KST) · 종류 · 결정 · 누가 · 대상\n\n', '# Decision records\n\nTime (KST) · Kind · Decision · By · Target\n\n'));
        await handle.writeFile(`- ${line}\n`);
      } finally {
        await handle.close();
      }
      this.recordReadmeLater(projectId);
      return true;
    });
    return this.queueDecisionWork(projectId,write);
  },

  // README: 자동 영역 표식 안만 다시 쓰고 그 밖은 사용자의 글로 남긴다. 상태가 바뀔 때 디바운스로 갱신.
  recordReadmeLater(projectId) {
    if (!this.dataDir || !SAFE_ID.test(String(projectId ?? '')) || !this.recordQueue) return;
    this.readmePending.add(projectId);
    if (this.readmeTimer) return;
    this.readmeTimer = setTimeout(() => {
      this.readmeTimer = null;
      const list = [...this.readmePending];
      this.readmePending.clear();
      this.recordChain = this.recordChain.then(async () => { for (const projectId of list) await this.refreshReadme(projectId); });
    }, RECORDS.readmeDebounceMs);
    this.readmeTimer.unref?.();
  },
  readmeRegion(project, runs) {
    const intake = project.intake, ap = project.autopilot, view = ap ? autopilotStage(project, runs) : null, problem = this.recordErrors.get(project.id);
    const say = (korean, english) => projectText(project, korean, english);
    const lines = [README_START, `# ${oneLine(project.name, 120)}`, ''];
    if (problem) lines.push(say(`> 기록 쓰기 문제(${problem.what}): ${problem.reason}. 이 폴더의 사본이 최신이 아닐 수 있습니다. 정본은 프로그램 안의 기록입니다.`,
      `> Record writing problem (${problem.what}): ${problem.what === 'capacity' ? 'The record folder reached its size limit, so new records are left out' : problem.reason}. The copies in this folder may not be up to date. The authoritative records are inside the program.`), '');
    lines.push(`- ${say('접수 상태', 'Setup status')}: ${intake?.status ?? say('(접수 없음)', '(no setup)')}${intake?.round ? say(` · 질문 ${intake.round}회차`, ` · question round ${intake.round}`) : ''}`);
    if (view) lines.push(`- ${say('자동 진행', 'Auto-run')}: ${ap.mode === 'auto' ? say('자동', 'automatic') : say('단계마다 확인', 'confirm each step')} · ${storedText(project, view, 'stage')}${view.next ? ` · ${say('다음', 'Next')}: ${oneLine(storedText(project, view, 'next'), 120)}` : ''}`);
    lines.push('', say('## 목표', '## Goals'), '');
    const mine = [...runs].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    lines.push(...(mine.length ? mine.map(run => `- ${oneLine(String(run.goal).split('\n')[0], 100)} — ${run.status}`) : [say('- (아직 없음)', '- (none yet)')]));
    const open = mine.find(run => !['completed', 'cancelled', 'limit_reached'].includes(run.status));
    lines.push('', say('## 다음 할 일', '## Next'), '', open ? `- ${say('진행 중', 'In progress')}: ${oneLine(String(open.goal).split('\n')[0], 100)} (${open.status})` : say('- 새 목표를 시작하거나 결정함을 확인하세요.', '- Start a new goal or check the Decision Inbox.'));
    lines.push('', ...say(['## 파일', '', '- `spec.json`, `*-spec.md`: 확정 사양', '- `attachments/`: 접수 첨부', '- `decisions.md`: 결정 기록', '- `deliveries/`: 요청과 회신(마스킹)', '- `evidence/`: 완료 근거 사본'],
      ['## Files', '', '- `spec.json`, `*-spec.md`: confirmed specification', '- `attachments/`: setup attachments', '- `decisions.md`: decision records', '- `deliveries/`: requests and replies (secrets masked)', '- `evidence/`: copies of completion evidence']),
      '', say(`(자동 갱신 ${stamp(this.now())} KST — 이 표식 사이만 바뀝니다)`, `(Updated automatically ${stamp(this.now())} KST — only the text between these marks changes)`), README_END);
    return lines.join('\n');
  },
  async refreshReadme(projectId) {
    return this.recordSafely(projectId, 'readme', async () => {
      const project = this.store.get('projects', projectId);
      if (!project) return false;
      const runs = this.store.all('runs').filter(run => run.projectId === projectId), dir = await this.recordDir(projectId), file = path.join(dir, 'README.md');
      let current = '';
      try {
        const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
          const info = await handle.stat();
          check(info.isFile() && info.nlink === 1 && info.size <= RECORDS.readmeMaxBytes, m('srverrors.records.readme'));
          current = await handle.readFile('utf8');
        } finally {
          await handle.close();
        }
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      const region = this.readmeRegion(project, runs), from = current.indexOf(README_START), to = current.indexOf(README_END);
      const next = from >= 0 && to > from ? `${current.slice(0, from)}${region}${current.slice(to + README_END.length)}`
        : current ? `${current.replace(/\s*$/, '\n\n')}${region}\n` : `${region}\n\n${projectText(project, '## 메모\n\n(이 아래에 직접 적은 글은 자동 갱신이 지우지 않습니다)', '## Notes\n\n(Automatic updates do not remove what you write below here)')}\n`;
      if (next === current) return true;
      await writePrivateFile(file, next);
      return true;
    });
  }
};
