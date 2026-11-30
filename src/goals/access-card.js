// 「필요한 접근」 카드가 보일 항목을 정한다(결함 71): 앱이 정책에 더할 수 있는 항목(pick)과, 더할 수 없어 안내만 하는 항목(info·left).
// 계획·막힘 기록의 needs는 사용자가 알아볼 이름이지 정책 항목 이름이 아니다: 인터넷은 정책의 셸 스위치로, node·git 같은 명령은 (Claude) 작업 폴더 셸이나 (Codex) 샌드박스 쓰기 범위로 바꿔서 체크할 수 있게 한다.
// 정말 앱이 열 수 없는 것(git push 같은 원격 변경)은 left에 이유와 함께 남기고 카드가 정책 화면 열기 버튼을 보인다.
import { m, isMsg, setMsg } from '../../public/i18n/index.js';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hardStopNeed, HARD_NEED_MSG, normalizeNeeds, needsGap, autoAddable } from './quiet/needs.js';
import { parseAllowedCommand } from './quiet/allowed-commands.js';
import { riskyNeed, needWhatMsg, shellValueMsg } from './plain-report.js';

const PUSH = /\bgit\s+(?:-\S+\s+)*push\b/;
const isCommand = n => n.kind === 'allowedCommand' || n.kind === 'safeCommand';
// 허용 목록에는 올릴 수 없지만 작업 폴더 셸(Claude)이나 샌드박스(Codex)로 쓸 수 있는 일반 개발 명령(인터프리터·git·빌드 도구). 삭제·ssh 같은 위험 명령은 해당하지 않는다.
const DEV_TOOLS = /^(?:node|nodejs|python3?|git|npm|npx|pnpm|yarn|make|deno|bun)$/;
const devTool = n => isCommand(n) && DEV_TOOLS.test(path.basename(String(n.value).split(' ')[0]).toLowerCase());
// push 대상: 작업 폴더의 .git/config 한 줄을 읽기만 한다(명령을 실행하지 않는다). 로컬 경로(또는 file://)일 때만.
export function pushTarget(workFolder) {
  try {
    const text = readFileSync(path.join(workFolder, '.git', 'config'), 'utf8'), section = text.split(/^\[/m).find(s => /^remote "origin"\]/.test(s));
    const url = section?.match(/^\s*url\s*=\s*(.+)$/m)?.[1]?.trim();
    if (!url) return null;
    const local = url.startsWith('file://') ? fileURLToPath(url) : url;
    return path.isAbsolute(local) ? local : null;
  } catch { return null; }
}
export function accessCardPlan(engine, project, rowNeeds, { max } = {}) {
  const needs = normalizeNeeds(rowNeeds, { max }), shell = project?.autonomyPolicy?.shell || {}, codex = engine.projectUsesCodex(project);
  const pick = needsGap(project, needs.filter(autoAddable), { max }).map(n => {      // 화면 언어로 읽히게 이름·값의 키를 함께 둔다(결함 124)
    const row = setMsg({ kind: n.kind, what: '', value: '', risky: riskyNeed(n), canWrite: n.kind === 'readFolder', expands: [n] }, 'what', needWhatMsg(n)), value = shellValueMsg(n);
    return isMsg(value) ? setMsg(row, 'value', value) : Object.assign(row, { value });
  });
  const info = [], infoMsgs = [], left = [];
  const note = msg => { info.push(String(msg));infoMsgs.push(msg); };
  const stay = (n, why) => left.push(isMsg(why) ? setMsg({ n }, 'why', why) : { n, why });
  // 같은 정책 항목이 다른 이유(요청한 셸·명령·인터넷)로 들어와도 목록·개수·체크박스는 하나다(결함 96): 이유만 한 줄에 덧붙인다.
  const addShell = (value, what, text, reason) => {      // what·text·reason은 m()
    if (shell[value] === true) return;
    const same = pick.find(p => p.kind === 'shell' && p.expands.some(e => e.value === value));
    if (same) { if (reason && !same.value.includes(String(reason))) setMsg(same, 'value', m('srvgoals.common.dotJoin', same.valueMsg ?? same.value, reason));return; }
    pick.push(setMsg(setMsg({ kind: 'shell', what: '', value: '', risky: false, canWrite: false, expands: [{ kind: 'shell', value }] }, 'what', what), 'value', text));
  };
  for (const n of needs.filter(n => !autoAddable(n))) {
    if (n.kind === 'network') {
      // 인터넷은 주소별 허용이 안 된다: 작업 폴더 셸 + 네트워크 스위치를 함께 켜면 인터넷 전체가 열린다.
      if (shell.workFolder === true && shell.network === true) continue;
      addShell('workFolder', m('srvgoals.accessCard.shellWork'), m('srvgoals.accessCard.shellWorkText'), m('srvgoals.accessCard.shellWorkForNetwork'));
      addShell('network', m('srvgoals.accessCard.networkWhat'), m('srvgoals.accessCard.networkValue', String(n.value)), String(n.value));      // 인터넷을 여러 번 적어도 스위치는 한 줄
    } else if (isCommand(n) && PUSH.test(n.value)) {
      const target = codex ? pushTarget(engine.accessWorkFolder?.(project) || project?.intake?.folder || '') : null;
      if (target) {
        if (needsGap(project, [{ kind: 'writeFolder', value: target }]).length) pick.push(setMsg(setMsg({ kind: 'writeFolder', what: '', value: '', risky: true, canWrite: false, expands: [{ kind: 'writeFolder', value: target }] }, 'what', m('srvgoals.accessCard.folderWrite')), 'value', m('srvgoals.accessCard.pushTarget', target)));
        note(m('srvgoals.accessCard.codexPush', String(n.value)));
      } else stay(n, m('srvgoals.accessCard.pushWhy'));
    } else if (hardStopNeed(n)) stay(n, HARD_NEED_MSG);
    else if (devTool(n)) {
      if (codex) note(m('srvgoals.accessCard.codexTool', String(n.value), parseAllowedCommand(n.value).errorMsg || m('srvgoals.accessCard.parsePlaceholder')));
      else {
        addShell('workFolder', m('srvgoals.accessCard.shellWork'), m('srvgoals.accessCard.shellToolText'), m('srvgoals.accessCard.shellForCommand'));
        note(m('srvgoals.accessCard.claudeTool', String(n.value), parseAllowedCommand(n.value).errorMsg || m('srvgoals.accessCard.parseInterpreter')));
      }
    } else if (isCommand(n)) stay(n, parseAllowedCommand(n.value).errorMsg || m('srvgoals.accessCard.notAllowable'));
    else stay(n, m('srvgoals.accessCard.cannotAdd'));
  }
  return { pick, info, infoMsgs, left };
}
export const accessCard = {
  accessCardPlan(project, rowNeeds, options) { return accessCardPlan(this, project, rowNeeds, options); }
};
