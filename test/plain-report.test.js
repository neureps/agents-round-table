import test from 'node:test';
import assert from 'node:assert/strict';
import { PLAIN_REPORT_RULES, REPORT_FIELDS, TITLE_RULE, plainText, plainTitle, runTitle, accessExplanation, explainNeed } from '../src/goals/plain-report.js';
import { REPLY_FORMAT } from '../src/goals/chat/context.js';
import { leadPrompt, reviewerPrompt } from '../src/goals/quiet/delegate/prompts.js';
import { goalsPrompt } from '../src/goals/intake/parse.js';
import { nextPrompt } from '../src/goals/autopilot/common.js';
import { bundleAskPrompt } from '../src/goals/chat/bundle-enrich.js';
import { buildChatContext } from '../src/goals/chat/context.js';

const FORBIDDEN = [/§\s*\d/, /\bprep\/\d/i, /[#＃]\s*\d/, /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/i, /\brev\d+\b/i, /\bC\d+\b/];

test('the plain-report rules carry the five-part format and the forbidden list, and every coordinator prompt that reaches the user includes them', () => {
  for (const field of REPORT_FIELDS) assert.ok(PLAIN_REPORT_RULES.includes(`「${field}:」`), field);
  for (const word of ['문서·절 번호', 'id', '해시', '내부 코드명', '영어 약어', '자세히 보기']) assert.ok(PLAIN_REPORT_RULES.includes(word), word);
  const project = { id: 'p', name: '프로젝트', autonomyPolicy: {}, intake: { spec: {}, firstGoals: [], goalChoices: [], questions: [] } };
  const view = { kind: 'decision', title: '결정', options: [{ id: 'fix', label: '수정' }] };
  assert.ok(leadPrompt(project, view).includes('쉬운 말 규칙'), 'quiet lead (rationale and answer reach the morning report)');
  assert.ok(reviewerPrompt(project, view, { choice: 'fix' }, 1).includes('쉬운 말 규칙'), 'quiet reviewer notes');
  assert.ok(buildChatContext({ store: { get: () => null, all: () => [], where: () => [], events: () => [] }, now: () => 0 }, { project, run: null, message: '안녕', recordsDir: null, withFormat: true }).text.includes('쉬운 말 규칙'), 'chat answer');
  assert.ok(bundleAskPrompt('문맥', { items: [{ n: 1, id: 'a', title: 't', detail: 'd', options: [], recommendation: null }] }).includes('쉬운 말로'), 'decision bundle');
  assert.ok(REPLY_FORMAT.includes('쉬운 말 규칙'));
  for (const prompt of [goalsPrompt({ spec: {}, sources: {} }), REPLY_FORMAT]) assert.ok(prompt.includes(TITLE_RULE.slice(0, 20)), 'goal titles are asked in plain short Korean');
  assert.ok(nextPrompt({ id: 'p', name: 'n', intake: { spec: {}, firstGoals: [], goalChoices: [] }, autopilot: {} }, []).includes(TITLE_RULE.slice(0, 20)));
});

test('plainText removes document/section numbers, ids and codes from text shown in app cards, and keeps ordinary sentences', () => {
  const dirty = ['필요한 접근: 읽기 폴더: /opt/x · 전역 패키지 유무 확인(§5 #4)', '07:00 보고 요약(prep/32, 30줄 이하): prep/30·prep/31만 읽고', '목표 3f2a6b3c-1111-2222-3333-444455556666 진행'];
  for (const text of dirty) { const clean = plainText(text);for (const re of FORBIDDEN.slice(0, 4)) assert.doesNotMatch(clean, re, clean); }
  assert.equal(plainText('이 폴더를 읽을 수 있게 됩니다.'), '이 폴더를 읽을 수 있게 됩니다.');
  assert.match(plainText('필요한 접근: 읽기 폴더: /opt/x · 전역 패키지 유무 확인(§5 #4)'), /^필요한 접근: 읽기 폴더: \/opt\/x · 전역 패키지 유무 확인$/);
});

test('plainTitle: the coordinator-given title wins; without it the original is cleaned of numbers, file names and abbreviations; nothing forbidden is left', () => {
  assert.equal(runTitle({ goal: '아무 원문', title: '분류 모델 첫 실측 결과 분석' }), '분류 모델 첫 실측 결과 분석');
  for (const goal of ['재시작 계획 확정과 v0.2 원본 처리', 'API-CONTRACT v0.3 문서 정리', '07을 읽고 05(API-CONTRACT)와 맞는지 확인', 'prep/13(sample-app 하니스) 실행', '/select 어댑터(select-server.mjs) 수정', '「C 첫 실측 분석과 performer 보정」', 'v4 C3 §5 #4 정리']) {
    const title = runTitle({ goal });
    for (const re of [...FORBIDDEN, /\.mjs/, /JUDGE/, /\bv\d+\.\d+/, /\//]) assert.doesNotMatch(title, re, `${goal} -> ${title}`);
    assert.ok(title.length > 0 && title.length <= 48);
  }
  assert.equal(runTitle({ goal: '' }), '이름 없는 작업');
  assert.equal(plainTitle('가'.repeat(80)).length, 48);
});

test('access cards explain what allowing makes possible and what happens if it is not allowed; no section numbers or ids appear', () => {
  const needs = [{ kind: 'readFolder', value: '/data/in' }, { kind: 'network', value: '내려받기' }, { kind: 'safeCommand', value: 'git-status' }, { kind: 'writeFolder', value: '/data/out' }, { kind: 'shell', value: 'workFolder' }];
  const text = accessExplanation(needs, '입력 자료 확인(§2 #3)');
  assert.match(text, /허용하면:/);assert.match(text, /허용하지 않으면:/);
  for (const re of FORBIDDEN) assert.doesNotMatch(text, re);
  for (const need of needs) { const e = explainNeed(need);assert.ok(e.allow.length > 10 && e.deny.length > 10, need.kind); }
});

import { plainReason, needWhat } from '../src/goals/plain-report.js';
test('situation lines are plain sentences and paths/commands go to the details line; access cards lead with what and why, raw values last', () => {
  assert.equal(plainReason('방해금지 중 접근 부족으로 건너뜀: 방해금지 정책에 없는 접근: ls -ld /Volumes/Data /Volumes/Data/Models'), '필요한 권한이 없어 멈췄습니다');
  assert.equal(plainReason('같은 실패 반복'), '같은 문제가 되풀이돼 멈췄습니다');
  assert.equal(plainReason(''), '이유가 기록되지 않았습니다');
  assert.doesNotMatch(plainReason('알 수 없는 사정: /opt/x/y 에서 실패'), /\//);
  const text = accessExplanation([{ kind: 'allowedCommand', value: '/bin/ls -ld /Volumes/Data' }, { kind: 'readFolder', value: '/Volumes/Data/Models' }], '모델 폴더 확인(§2)');
  const [main, details] = text.split('\n자세히 보기: ');
  assert.match(main, /^필요한 권한: 명령 실행, 폴더 읽기\n허용하면:/);assert.doesNotMatch(main, /\/Volumes|\/bin\//, 'no path or command before the details line');
  assert.match(details, /명령 실행: \/bin\/ls -ld \/Volumes\/Data/);assert.match(details, /폴더 읽기: \/Volumes\/Data\/Models/);assert.match(details, /이유 — 모델 폴더 확인/);
  assert.equal(needWhat({ kind: 'network' }), '인터넷 사용');
  assert.match(TITLE_RULE, /자연스러운 한국어 어순/);
});
