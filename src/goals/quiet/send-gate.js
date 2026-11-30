// 보내기 전 확인 한 벌. 방해금지 중에 만든 전달은 만든 때의 세대(generation)를 달고 나가며, 보내기 직전에 이 모듈이 다시 확인한다.
import { quietEnabled, GOAL_HARD_STATES } from '../quiet-v2.js';
import { check } from '../../core/util.js';
import { SEND_BLOCK, sendBlockPart } from './labels.js';

const projectOfRun = (engine, run) => run?.projectId ? engine.store.get('projects', run.projectId) : null;

// 발송 직전 검사는 이 셋뿐이다: generation 일치, 사용자 중지 latch 없음, 대상 목표가 stopped_hard·skipped가 아님.
// 방해금지와 상관없이 보낸 전달(stamp 없음)은 건드리지 않는다.
export function quietSendBlock(engine, project, { generation, run = null } = {}) {
  if (generation === undefined || generation === null) return null;
  if (!quietEnabled(project) || project.quietMode.generation !== generation) return String(SEND_BLOCK.state);
  if (project.autopilot?.stoppedByUser === true) return String(SEND_BLOCK.userStop);      // 사용자 중지 latch만 본다(시스템 원인의 멈춤은 idle로 둔다)
  const current = run ? engine.store.get('runs', run.id) : null;
  if (current && GOAL_HARD_STATES.includes(current.status)) return String(SEND_BLOCK.hardGoal);
  return null;
}
// 전달에 달 세대 표시: 방해금지가 켜진 프로젝트의 목표이면 그 세대, 아니면 undefined.
export const quietStamp = (engine, run) => {
  const project = projectOfRun(engine, run);
  return quietEnabled(project) ? project.quietMode.generation : undefined;
};
// 목표에 딸린 전달의 막힘 이유(없으면 null): 프로젝트가 없는 목표는 막지 않는다.
export const quietRunSendBlock = (engine, run, generation) => (run.projectId ? quietSendBlock(engine, engine.store.get('projects', run.projectId), { generation, run }) : null);
// 목표 없는 요청(대신 결정·남은 일 확인)의 보내기 직전 확인: 세대·중지 확인에 더해 요청을 중단했거나 서버가 끌 준비 중이면 보내지 않는다. beforeDispatch 인자로 쓴다.
export const quietDispatchGate = (engine, { projectId, generation, signal, fallback }) => () => {
  const block = quietSendBlock(engine, engine.store.get('projects', projectId), { generation });
  check(!block && !signal.aborted && !engine.draining, block ? sendBlockPart(block) : fallback, 409);
};
