// 확정된 사양에서 새 목표의 기본값을 정하고(specDefaults), 「사양대로 첫 목표 만들기」로 모델 호출 없이 목표를 만든다(goalFromSpec).
// 값은 사양의 칸에서 규칙으로만 정한다: 작업 방식 → 프리셋, 시간 상한 → 30분/1시간/3시간 중 가까운 것, 할 것 → 목표 문장, 완료 조건은 **기본이 사용자 확인**이다(문장은 목표 본문에 넣는다).
// 완료 조건 문장의 백틱 명령은 "후보"로만 알려 준다: 서버가 직접 실행하는 검증기가 되므로 사용자가 화면에서 원문을 보고 체크했을 때만 테스트 명령이 되고,
// 후보 자체도 사용자가 직접 쓴 글(요구사항 인용·직접 입력한 답)에서 나온 값일 때만 만든다(추천·선택지·첨부 출처는 제외). 리뷰 공급자는 총괄과 다른 쪽이 기본이다.
import { check, uuid } from '../core/util.js';
import { QUICK_MINUTES } from './tasks.js';
import { presetOf } from './intake/spec.js';
import { specSource } from './spec-block.js';
import { projectText } from '../core/reply-language.js';
import { m } from '../../public/i18n/index.js';

// 후보로 받는 명령: 허용된 실행 도구의 하위 명령 한 줄뿐이다(npm/pnpm/yarn test·run <이름>, pytest, make·cargo·go·mvn·gradle <하위 명령>). 셸·인터프리터·경로 실행·npx는 없다.
const WORD = '[A-Za-z0-9][A-Za-z0-9:_.=@/-]*';
const ARG = `(?:--|\\./\\.\\.\\.|-{0,2}(?:\\./)?${WORD})`;      // 옵션(--run, -q)·구분자(--)·상대 경로(./pkg, ./...)도 받는다
const RUNNERS = new RegExp(`^(?:(?:npm|pnpm|yarn) (?:test|run ${WORD})|pytest|(?:make|cargo|go|mvn|gradle) ${WORD})(?: ${ARG})*$`);
const collapseSpaces = value => String(value ?? '').replace(/\s+/g, ' ').trim();

// 허용된 실행 도구의 하위 명령 한 줄(npm/pnpm/yarn test·run <이름>, pytest, make·cargo·go·mvn·gradle <하위 명령>)만 검증한다.
export function safeRunnerCommand(value) {
  if (typeof value !== 'string') return null;
  const text = collapseSpaces(value);
  if (text.length < 2 || text.length > 200) return null;
  const climbs = /(^|[ /])\.\.($|[ /])/.test(text);      // 상위 폴더로 올라가는 경로
  if (!RUNNERS.test(text) || climbs || text.includes('//') || text.split(' ').slice(1).some(word => word.startsWith('/'))) return null;
  return text;
}

// 완료 조건 문장 속 백틱 명령 중 허용 목록에 맞는 첫 번째(없으면 null). 경로 이동(..)과 절대 경로 인자는 거절한다.
export function specCommand(done) {
  for (const match of String(done ?? '').matchAll(/`([^`\n]{2,200})`/g)) {
    const candidate = safeRunnerCommand(match[1]);
    if (candidate) return candidate;
  }
  return null;
}
// 시간 상한 칸의 첫 숫자(분)를 선택지 중 가장 가까운 값으로(같은 거리면 긴 쪽). 숫자가 없으면 1시간.
export function specMinutes(limits) {
  const minutes = Number(String(limits ?? '').match(/\d+/)?.[0]);
  if (!Number.isFinite(minutes) || minutes <= 0) return 60;
  return QUICK_MINUTES.reduce((best, value) => (Math.abs(value - minutes) <= Math.abs(best - minutes) ? value : best), QUICK_MINUTES[0]);
}
// 확정된 사양이 있는 프로젝트의 목표 기본값. 사양이 없거나 만들 내용이 없으면 null. completion은 늘 'confirm'이고 commandCandidate만 따로 있다.
export function specDefaults(project) {
  const intake = project?.intake;
  if (!intake || intake.status !== 'confirmed' || !intake.spec) return null;
  const spec = intake.spec, usable = key => (spec[key] && intake.sources?.[key]?.lost !== true ? collapseSpaces(spec[key]) : '');
  const task = usable('scope_in') || usable('outcome');
  if (!task) return null;
  const done = usable('done'), outcome = usable('outcome'), preset = presetOf(spec.workMode).id;
  const commandCandidate = done && specSource(intake, 'done').direct ? specCommand(done) : null;
  const say = (korean, english) => projectText(project, korean, english);
  const parts = [task, ...(outcome && outcome !== task ? [say(`끝났을 때 결과: ${outcome}`, `Result when finished: ${outcome}`)] : []),
    ...(usable('scope_out') ? [say(`하지 않을 것: ${usable('scope_out')}`, `Not to do: ${usable('scope_out')}`)] : []),
    ...(done ? [say(`완료 조건(사양): ${done}`, `Completion conditions (specification): ${done}`)] : [])];
  // 목표 문장에 들어간 값 중 하나라도 첨부에서 인용한 것이면(제3자가 쓴 글일 수 있다) 접근 단서를 제안하지 않는다.
  const fromAttachment = ['scope_in', 'outcome', 'scope_out', 'done'].some(key => usable(key) && intake.sources?.[key]?.attachment !== undefined);
  const fromAuto = ['scope_in', 'outcome', 'scope_out', 'done'].some(key => usable(key) && intake.sources?.[key]?.auto === true);      // 자동이 채운 추천 값
  return { text: parts.join('\n'), title: task.slice(0, 120), preset, minutes: specMinutes(spec.limits), completion: 'confirm', commandCandidate, done,
    folder: intake.folder, provider: intake.lead?.provider ?? null, fromAttachment, fromAuto };
}

export const specGoal = {
  // 목표 만들기 기본값(화면의 새 목표 기본 선택과 버튼 요약에 쓴다). 폴더 경로는 내지 않는다.
  specDefaultsFor(projectId) {
    const found = specDefaults(this.store.get('projects', projectId));
    if (!found) return null;
    const { folder, provider, ...rest } = found;
    return { ...rest, provider, hasFolder: Boolean(folder) };
  },
  // 프로젝트의 접수 역할 구성(화면 표시용): 공급자·모델·추론 강도만 준다(세션 id·폴더 경로 없음). 없으면 null.
  projectRolesFor(projectId) {
    const roles = this.store.get('projects', projectId)?.roles;
    if (!roles) return null;
    const collapseSpaces = role => (role ? { provider: role.provider, model: role.model ?? null, effort: role.effort ?? null } : undefined);
    return { preset: roles.preset, lead: collapseSpaces(roles.lead), ...(roles.worker ? { worker: collapseSpaces(roles.worker) } : {}), ...(roles.reviewer
      ? { reviewer: collapseSpaces(roles.reviewer) } : {}) };
  },
  // 사양대로 첫 목표 만들기: 모델을 부르지 않고 사양의 값으로 빠른 시작과 같은 길(quickGoal)로 목표를 만들고 시작한다. 같은 requestId는 같은 목표를 돌려준다.
  // useCommand가 true일 때만(사용자가 화면에서 후보 원문을 보고 체크했을 때) 서버가 다시 계산한 후보를 테스트 명령으로 쓴다. 그 밖에는 사용자 확인이다.
  async goalFromSpec(projectId, input = {}, { joined = false } = {}) {
    check(!this.draining, m('srverrors.app.draining'), 409);
    check(input && typeof input === 'object' && uuid(input.requestId), m('srverrors.request.id'));
    check(input.useCommand === undefined || typeof input.useCommand === 'boolean', m('srverrors.spec.useCommand'));
    const project = this.store.get('projects', projectId);
    check(project, m('srverrors.project.notFound'), 404);
    const stopGeneration = project.stopGeneration || 0;
    const found = specDefaults(project);
    check(found, m('srverrors.spec.noGoal'), 409);
    check(input.useCommand !== true || found.commandCandidate, m('srverrors.spec.noCommand'), 409);
    await this.workFolder(found.folder);      // 접수 때 정한 폴더도 지금 규칙을 다시 통과해야 한다
    const request = { requestId: input.requestId, text: found.text, folder: found.folder, provider: found.provider, projectId,
      completion: input.useCommand === true ? 'command'
        : 'confirm', minutes: found.minutes, accessSource: found.fromAttachment ? 'goal-attachment'
          : found.fromAuto ? 'goal-model' : 'goal-user', picked: {} };      // picked가 비어 있으니 에이전트는 "자동"
    if (input.useCommand === true) request.command = found.commandCandidate;
    if (project.roles) request.useProjectRoles = true;      // 접수에서 정한 역할 구성을 그대로 쓴다
    else if (found.preset !== 'solo') request.preset = found.preset;
    const release = this.claimStart({ projectId, folder: found.folder });      // 한 번에 목표 하나: 프로젝트·폴더를 잡고 시작한다
    try {
      return await this.quickGoal(request, { defaultCwd: found.folder, joined, claimed: true, stopGeneration });
    } finally {
      release();
    }
  }
};
