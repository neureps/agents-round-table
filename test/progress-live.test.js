import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Store } from '../src/core/store.js';
import { Engine } from '../src/engine.js';
import { entriesOf } from '../src/agents/providers/stream-entries.js';
import { PUBLIC_ACTOR } from '../src/core/actor.js';
import { renderProjectChatFeed } from '../public/views/render-project-chat.js';
import { renderWorkSummary, homeCards } from '../public/views/work-summary.js';
import { renderIdeExplorer } from '../public/views/render-ide-shell.js';
import { workStatusStrip } from '../public/views/work-status-strip.js';
import { render } from '../public/i18n/index.js';

// 2026-11-29 실사용(사용자 「진행 현황이 직관적이지가 않은데」「지금 열심히 하고 있는 게 무언지를 한 줄로」): 화면에는 「작업 중 · 8분」과 도구 줄만 있었다.
const claudeTool = (name, input, tool = `t${Math.random().toString(36).slice(2)}`) => ({ type: 'assistant', message: { content: [{ type: 'tool_use', id: tool, name, input }] } });
const claudeText = text => ({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
function world(t) {
  let at = 1_000_000;
  const store = new Store(), engine = new Engine(store, { now: () => (at += 1000) });
  t.after(async () => { await engine.shutdown(); store.close(); });
  store.put('projects', { id: 'p', name: '종이배 놀이', createdAt: 1, intake: { status: 'confirmed', firstGoals: [{ title: '골격' }, { title: '봇' }, { title: '렌더' }], goalChoices: [{ index: 0, status: 'created', runId: 'r' }, { index: 1, status: 'proposed' }, { index: 2, status: 'proposed' }] } });
  store.put('runs', { id: 'r', projectId: 'p', status: 'waiting_result', version: 1, goal: '골격', startedAt: 1, createdAt: 1, cwd: '/work', criteria: [], sessionId: 's', iteration: 1, limits: {} });
  store.put('deliveries', { id: 'd', runId: 'r', projectId: 'p', sessionId: 's', kind: 'work', status: 'running', version: 1, createdAt: 2 });
  store.put('sessions', { id: 's', name: 'worker', provider: 'claude', state: 'working', role: 'actor', cwd: '/work', createdAt: 1 });
  const feed = (provider, event) => { for (const entry of entriesOf(provider, event)) engine.recordStream('d', entry); };
  const state = () => ({ projects: [store.get('projects', 'p')], runs: store.all('runs'), sessions: store.all('sessions'), deliveries: store.all('deliveries'), decisions: [], progress: engine.progressView() });
  return { store, engine, feed, state };
}
const places = w => { const s = w.state(); return [renderWorkSummary(s.projects[0], s), homeCards(s).work[0].html]; };

// 글자 무게를 나누는 태그를 걷어 낸 보이는 글(명령 칸의 표시는 남긴다).
const plain = html => html.replace(/<\/?strong[^>]*>/g, '').replace(/<span class="chat-tool-(?:meta|fail)">((?:(?!<\/?span)[\s\S]|<span class="chat-terminal-command">[\s\S]*?<\/span>|<span class="chat-tool-fail">[\s\S]*?<\/span>)*)<\/span>/g, '$1').replace(/<span class="chat-tool-fail">([^<]*)<\/span>/g, '$1');
test('the in-progress item of a Claude task list is the one line, with its position, and it changes the screens as the list changes', t => {
  const w = world(t);
  w.feed('claude', claudeTool('TodoWrite', { todos: [{ content: '작업 공간', status: 'completed' }, { content: '붓 보간 시험', activeForm: '붓 보간 시험 작성', status: 'in_progress' }, { content: '점유율', status: 'pending' }] }));
  for (const html of places(w)) assert.match(html, /붓 보간 시험 작성 \(1\/3\)/);
  w.feed('claude', claudeTool('TaskCreate', { subject: '점유율 계산', activeForm: '점유율 계산 작성' }));
  w.feed('claude', claudeTool('TaskUpdate', { taskId: '1', status: 'in_progress' }));
  for (const html of places(w)) assert.match(html, /점유율 계산 작성 \(0\/1\)/);
});
test('a Codex plan update drives the same line, in both Codex shapes', t => {
  const w = world(t);
  w.feed('codex', { type: 'item.updated', item: { type: 'todo_list', items: [{ text: 'Scaffold', completed: true }, { text: 'Write the brush tests', completed: false }] } });
  for (const html of places(w)) assert.match(html, /Write the brush tests \(1\/2\)/);
  w.engine.recordStream('d', { type: 'plan', items: [{ text: 'Score grid', status: 'in_progress' }] });
  for (const html of places(w)) assert.match(html, /Score grid \(0\/1\)/);
});
test('without a list the last note is used, and without a note the line is guessed from the tool; the last action and counts are shown', t => {
  const w = world(t);
  w.feed('claude', claudeTool('Write', { file_path: '/work/core/test/patch.test.ts' }));
  assert.equal(w.engine.progressView().r.now.text, 'core/test 파일 작성 중');
  assert.equal(render(w.engine.progressView().r.now.textMsg, 'en'), 'Writing files in core/test');
  w.feed('claude', claudeText('붓 보간 시험을 작성합니다. 그다음 점유율을 봅니다.'));
  w.feed('claude', claudeTool('Bash', { command: 'npm test' }));
  const [summary, card] = places(w);
  for (const html of [summary, card]) assert.match(html, /붓 보간 시험을 작성합니다\./);
  assert.match(summary, /· 시험 실행 <details class="progress-raw"><summary>원문 보기<\/summary><code>npm test<\/code>/);assert.match(summary, /파일 1개 작성 · 명령 1번/);assert.match(card, /계획 완료 0\/3 · 1번째 진행 중/);assert.match(card, /data-ago="\d+"/);
  const hidden = w.engine.progressView({ actor: PUBLIC_ACTOR }).r;
  assert.equal(hidden.last.target, '');assert.equal(hidden.commands, 1);
});
test('the plan shows in the sidebar and the top strip, with goals that have not started as waiting', t => {
  const w = world(t), s = w.state();
  const side = renderIdeExplorer(s, { selectedProject: 'p' });
  assert.match(side, /ide-tree-planned[\s\S]*봇[\s\S]*대기/);assert.match(side, /렌더/);
  assert.match(workStatusStrip({ state: s, view: 'goals', selectedProject: 'p' }).text, /계획 완료 0\/3 · 1번째 진행 중/);
});
test('writes that follow one another are one growing row headed by what they are for; another kind of action starts a new row; a failure stands out', t => {
  const w = world(t);
  const feed = () => renderProjectChatFeed([{ id: 'd', targetRole: 'worker', status: 'running', createdAt: 1, entries: w.store.streamSince('d', 0, 500) }]);
  w.feed('claude', claudeText('붓 보간 시험을 작성합니다.'));
  const write = (name, id, failed = false) => { w.feed('claude', claudeTool('Write', { file_path: `/work/core/${name}.ts` }, id));w.feed('claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok', ...(failed ? { is_error: true } : {}) }] } }); };
  write('a', 'w1');write('b', 'w2');
  assert.match(plain(feed()), /붓 보간 시험을 작성합니다\. — 파일 2개 작성 · 성공/);
  write('c', 'w3');
  assert.match(plain(feed()), /파일 3개 작성/);assert.doesNotMatch(feed(), /성공 여부 미확인/);
  w.feed('claude', claudeTool('Bash', { command: 'npm test' }, 'b1'));
  write('d', 'w4');write('e', 'w5', true);
  const html = feed();
  assert.match(plain(html), /파일 3개 작성[\s\S]*npm test[\s\S]*파일 2개 작성 · 실패 1건/);assert.match(html, /has-failure/);
});

// 사용자 피드백(2026-11-29): 도구 줄 전체가 굵었다. 목적 문장(없으면 동작 이름)만 굵고, 횟수·결과는 흐린 보통 글씨, 실패만 경고색이다.
test('only the most important part of a tool row is bold, and only a failure is coloured', t => {
  const w = world(t);
  w.feed('claude', claudeText('흉내 입력을 추가합니다.'));
  for (const [id, failed] of [['a', false], ['b', true]]) { w.feed('claude', claudeTool('Bash', { command: 'npm test' }, id));w.feed('claude', { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'x', ...(failed ? { is_error: true } : {}) }] } }); }
  const html = renderProjectChatFeed([{ id: 'd', targetRole: 'worker', status: 'running', createdAt: 1, entries: w.store.streamSince('d', 0, 500) }]);
  assert.match(html, /<summary>실행 · <strong class="chat-tool-main">흉내 입력을 추가합니다\.<\/strong><span class="chat-tool-meta"> — 명령 2번 실행 · <span class="chat-tool-fail">실패 1건<\/span><\/span><\/summary>/);
  const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');
  assert.match(css, /\.chat-msg details>summary\{font-weight:400\}/);assert.match(css, /\.chat-tool-main\{font-weight:700/);assert.match(css, /\.chat-tool-meta\{font-weight:400;color:var\(--muted/);
  assert.doesNotMatch(css, /has-failure summary/);
});
