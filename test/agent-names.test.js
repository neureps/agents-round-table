import test from 'node:test';
import assert from 'node:assert/strict';
import { agentDisplayName, agentGroups, agentPlace, agentStateText } from '../public/shared/agent-names.js';

const state = {
  projects: [{ id: 'p1', name: 'labproj 분류 모델 제작', intake: { lead: { sessionId: 'lead' } }, roles: { leadSessionId: 'lead', workerSessionId: 'w1', reviewerSessionId: 'r1' } },
    { id: 'p2', name: '다른 프로젝트' }],
  sessions: [
    { id: 'lead', provider: 'claude', model: 'claude-opus-5-5', role: 'coordinator', createdFor: 'p1', createdAt: 1, name: '새 프로젝트 · 임시 제목 총괄' },
    { id: 'w1', provider: 'codex', model: 'gpt-6-luna', role: 'actor', createdFor: 'p1', createdAt: 2, name: 'Codex · labproj' },
    { id: 'w2', provider: 'codex', model: 'gpt-6-luna', role: 'actor', createdFor: 'p1', createdAt: 3, name: 'Codex · labproj 2' },
    { id: 'r1', provider: 'claude', model: 'opus', role: 'reviewer', createdFor: 'p1', createdAt: 4, name: 'x' },
    { id: 'mine', provider: 'claude', model: 'claude-opus-5-5', role: 'actor', createdFor: 'p1', createdAt: 5, name: '내가 지은 이름', nameSource: 'user' },
    { id: 'free', provider: 'codex', model: null, role: 'actor', createdAt: 6, name: 'Codex · labproj' },
    { id: 'old', provider: 'claude', model: 'claude-sonnet-5-5', role: 'actor', createdAt: 7, name: '연결만 된 옛 이름' }]
};

test('auto names are 「프로젝트 이름 · 역할 · 모델 이름」, follow the project title, role and model, number a second same role, and never touch a name the user chose', () => {
  const name = id => agentDisplayName(state.sessions.find(s => s.id === id), state);
  assert.equal(name('lead'), 'labproj 분류 모델 제작 · 총괄 · Opus 5.5');
  assert.equal(name('w1'), 'labproj 분류 모델 제작 · 실행 · GPT 6 Luna');
  assert.equal(name('w2'), 'labproj 분류 모델 제작 · 실행 · GPT 6 Luna 2');
  assert.equal(name('r1'), 'labproj 분류 모델 제작 · 리뷰 · Opus (최신)', 'an alias reads as latest');
  assert.equal(name('mine'), '내가 지은 이름');
  assert.equal(name('free'), 'Codex · labproj', 'no project: the stored name');
  const renamed = { ...state, projects: [{ ...state.projects[0], name: '새 제목' }, state.projects[1]] };
  assert.equal(agentDisplayName(state.sessions[0], renamed), '새 제목 · 총괄 · Opus 5.5');
  const changedModel = { ...state, sessions: state.sessions.map(s => (s.id === 'lead' ? { ...s, model: 'claude-fable-5-2' } : s)) };
  assert.equal(agentDisplayName(changedModel.sessions[0], changedModel), 'labproj 분류 모델 제작 · 총괄 · Fable 5.2');
  assert.equal(agentDisplayName({ ...state.sessions[0], model: null }, state), 'labproj 분류 모델 제작 · 총괄 · 공급자 기본');
});

test('the list is grouped by project with the role order 총괄 → 실행 → 리뷰, and agents without a project go to 「프로젝트 없음」 last', () => {
  const groups = agentGroups(state.sessions, state);
  assert.deepEqual(groups.map(g => g.title), ['labproj 분류 모델 제작', '프로젝트 없음']);
  assert.deepEqual(groups[0].items.map(i => [i.session.id, i.role]), [['lead', 'coordinator'], ['w1', 'actor'], ['w2', 'actor'], ['mine', 'actor'], ['r1', 'reviewer']]);
  assert.deepEqual(groups[1].items.map(i => i.session.id), ['free', 'old']);
  assert.equal(agentPlace(state.sessions[6], state).project, null);
});

test('state lines are plain words and carry no internal terms', () => {
  assert.equal(agentStateText('disconnected'), '연결 끊김(다시 연결 필요)');
  for (const s of ['idle', 'working', 'unknown', 'approval_required', 'weird']) assert.doesNotMatch(agentStateText(s), /관리 CLI|재연결 필요 ·/);
});
