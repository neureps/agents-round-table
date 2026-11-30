import { check, text } from '../core/util.js';
import { m } from '../../public/i18n/index.js';
import { defaultCriterionLabel } from '../../public/shared/default-criteria.js';

// 빠른 시작의 선택지. 시간 상한은 분 단위, 완료 조건은 사용자 확인·테스트 명령·둘 다다.
export const QUICK_MINUTES = [30, 60, 180];
export const QUICK_COMPLETIONS = ['confirm', 'command', 'both'];
// Not serializable or client-provided: only the server's generator can mark this default.
const defaultResultConfirmation = Symbol('default-result-confirmation');
export const isDefaultResultConfirmation = criterion => criterion?.[defaultResultConfirmation] === true && criterion.type === 'manual';
export const allowsDefaultResultDelegation = (choice, authorization, goal) => choice?.delegateDecision!==false
  && authorization?.delegateDecisions!==false && goal?.autonomy!=='confirm';

// 목표 문장의 첫 비어 있지 않은 줄을 제목으로 쓴다. 120자를 넘으면 단어 경계에서 자른다.
export function goalTitle(sentence) {
  const first = String(sentence ?? '').split('\n').map(line => line.trim()).find(Boolean) ?? '';
  if (first.length <= 120) return first;
  const cut = first.slice(0, 120), space = cut.lastIndexOf(' ');
  return (space >= 60 ? cut.slice(0, space) : cut).trim();
}

// 한 줄 명령을 공백으로 실행 파일과 인수로 나눈다. 셸 해석도 따옴표 처리도 없다(복잡한 명령은 상세 목표 만들기를 쓴다).
export function splitCommand(line) {
  const parts = String(line ?? '').trim().split(/\s+/).filter(Boolean);
  check(parts.length > 0 && parts.length <= 50 && parts.every(part => part.length <= 1000 && !part.includes('\0')), m('srverrors.task.command'));
  return { command: parts[0], args: parts.slice(1) };
}

// 앱이 붙이는 기본 완료 조건 이름의 영어. 영어 프로젝트는 목표를 만들 때 이 글로 저장한다(모델에게 보내는 조건 문장도 영어가 된다). 사용자가 쓴 이름은 바꾸지 않는다.
export function localizeDefaultCriteria(definitions, language) {
  if (language !== 'en') return definitions;
  for (const item of definitions) {
    const label = defaultCriterionLabel(item.id, item.label);
    if (label) item.label = label;
  }
  return definitions;
}
// 일반 목표의 완료 조건: 담당 에이전트의 결과 보고는 항상 들어가고, 선택에 따라 사용자 확인·명령 검증이 더해진다.
export function completionDefinitions(completion, commandLine, { defaultConfirmation = false } = {}) {
  check(QUICK_COMPLETIONS.includes(completion), m('srverrors.task.completion'));
  const report = { id: 'task', type: 'actor', label: '담당 에이전트가 지정한 할 일의 수행 결과와 근거를 보고한다' };
  const confirm = { id: 'user_confirm', type: 'manual', label: '사용자가 결과를 확인하고 완료로 정한다' };
  if(defaultConfirmation) Object.defineProperty(confirm, defaultResultConfirmation, { value:true });
  if (completion === 'confirm') return [report, confirm];
  const { command, args } = splitCommand(commandLine);
  const verify = { id: 'check', type: 'command', label: `테스트 명령 통과: ${[command, ...args].join(' ').slice(0, 300)}`, command, args };
  return completion === 'command' ? [report, verify] : [report, verify, confirm];
}

// Existing stored goals keep their previous shape and execution policy.
export function taskInput(input, { defaultConfirmation = false } = {}) {
  if (input.workMode === undefined) return { goal: text(input.goal, '목표'), description: '', definitions: input.criteria };
  check(['general', 'collaboration'].includes(input.workMode), m('srverrors.task.workMode'));
  const goal = text(input.goal, '작업 이름', 120), description = text(input.description, '할 일 세부 설명', 16000);
  if (input.workMode === 'general') {
    check(input.criteria === undefined, m('srverrors.task.generalCriteria'));
    check(input.completion === undefined || QUICK_COMPLETIONS.includes(input.completion), m('srverrors.task.completion'));
    check(!input.workerId && !input.reviewerId && input.delegateDecisions !== true, m('srverrors.task.generalRoles'));
  }
  const general = input.workMode === 'general' && input.criteria === undefined;
  const definitions = general && input.completion !== undefined ? completionDefinitions(input.completion, input.command,{defaultConfirmation})
    : general ? [{ id: 'task', type: 'actor', label: '담당 에이전트가 지정한 할 일의 수행 결과와 근거를 보고한다' }] : input.criteria;
  return { workMode: input.workMode, goal, description, definitions };
}
export function taskDescription(run) { return run.description ? `\n할 일 세부 설명:\n${run.description}\n` : ''; }
