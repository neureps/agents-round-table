// 방해금지에서 막힌·멈춘 목표를 재개하는 유일한 경로(백오프 30초·2분·5분·15분, 5번째 실패에는 건너뜀)와 이어갈 때 붙이는 작업 폴더 요약.
import { inEnglish, storedText } from '../../../core/reply-language.js';
import { stat } from 'node:fs/promises';
import { cleanLine } from '../../../core/text.js';
import { git } from '../checkpoint.js';
import { BACKOFF_MS, HEAL_EXEMPT_MS, RESUME_BACKOFF_MS } from '../constants.js';
import { m } from '../../../../public/i18n/index.js';
import { errorPart } from '../labels.js';
import { canAutoResume, pausedByUser } from '../../run-lifecycle.js';

// 영어 프로젝트의 같은 요약.
async function englishBrief(run, project, folder) {
  const lines = [`Goal: ${cleanLine(run.goal, 300)}`];
  if (folder && await git(folder, ['rev-parse', '--is-inside-work-tree']) === 'true') {
    lines.push(`git status:\n${cleanLine(await git(folder, ['status', '--short']) || '(no changes)', 1500)}`);
    lines.push(`git diff summary:\n${cleanLine(await git(folder, ['diff', '--stat', 'HEAD']) || '(none)', 1200)}`);
  } else lines.push('The work folder is not a git repository.');
  const last = (run.criteria || []).map(c => `${storedText(project, c, 'label')}: ${c.status}${c.evidence?.at(-1)?.detail ? ` (${cleanLine(storedText(project, c.evidence.at(-1), 'detail'), 160)})` : ''}`);
  lines.push(`Last check results:\n${last.join('\n') || '(none)'}`);
  if (run.lastResult) lines.push(`Summary of the previous result: ${cleanLine(run.lastResult, 600)}`);
  return lines.join('\n');
}
export const quietRecoveryResume = {
  // 재개: 실패하면 시간 기반 백오프(30초·2분·5분·15분)로 다시 시도하고, 5번째 실패에는 목표를 건너뛰고 기록한다(끝: 진행 또는 skip).
  quietResumeRun(projectId, runId) {
    const run = this.store.get('runs', runId);
    if (!run) return;
    if (!canAutoResume(this.store.get('projects', run.projectId ?? projectId), run)) {      // 사용자의 일시정지는 방해금지 복구·재시작이 풀지 않는다(결함 147)
      if (run.quietResume && (run.projectPause || pausedByUser(run))) { delete run.quietResume;this.store.put('runs', run); }      // 멈춘 목표의 재시도 예약은 거둔다. 막힘 목표의 예약은 재개 뒤에 쓴다
      return;
    }
    try {
      this.change(runId, 'resume');
      const cur = this.store.get('runs', runId);
      if (cur?.quietResume) { delete cur.quietResume;this.store.put('runs', cur); }
    } catch (error) {
      const cur = this.store.get('runs', runId), project0 = this.store.get('projects', projectId);
      // 이 목표의 세션이 지금 연결 복구 중이면(사다리가 재시험·재연결·교체를 하는 중) 재개 실패를 세지 않는다: 복구가 끝나면 이어 간다(복구 한도가 따로 끝을 정한다).
      // 면제는 복구 대상 세션(quietSeats)에만, 최대 30분(HEAL_EXEMPT_MS)까지다.
      const seatIds = project0 ? new Set(this.quietSeats(project0).map(([, sid]) => sid)) : new Set();
      const healing = project0 && this.runSessionIds(cur).some(sid => seatIds.has(sid) && project0.quietHeal?.[sid]?.stage !== undefined);
      const since = cur.quietResume?.healingSince ?? this.now();
      if (healing && this.now() - since <= HEAL_EXEMPT_MS) { cur.quietResume = { attempts: cur.quietResume?.attempts || 0, nextAt: this.now() + BACKOFF_MS[0], lastError: cleanLine(error.message, 160), healing: true, healingSince: since };this.store.put('runs', cur);return; }
      const attempts = (cur.quietResume?.attempts || 0) + 1;
      if (attempts >= RESUME_BACKOFF_MS.length + 1) {
        delete cur.quietResume;this.store.put('runs', cur);
        const project = this.store.get('projects', projectId);
        if (project) this.quietSkipRun(project, cur, m('srvquiet.skip.resumeFailed', errorPart(error, 120)));
        return;
      }
      cur.quietResume = { attempts, nextAt: this.now() + RESUME_BACKOFF_MS[attempts - 1], lastError: cleanLine(error.message, 160) };
      this.store.put('runs', cur);
    }
  },
  // 작업 폴더의 현재 상태 요약: git status·diff 요약과 마지막 체크 결과.
  async quietWorkspaceBrief(run) {
    const project = this.store.get('projects', run.projectId), folder = project?.intake?.folder || '';
    if (inEnglish(project)) return englishBrief(run, project, folder);
    const lines = [`목표: ${cleanLine(run.goal, 300)}`];
    if (folder && await git(folder, ['rev-parse', '--is-inside-work-tree']) === 'true') {
      lines.push(`git status:\n${cleanLine(await git(folder, ['status', '--short']) || '(변경 없음)', 1500)}`);
      lines.push(`git diff 요약:\n${cleanLine(await git(folder, ['diff', '--stat', 'HEAD']) || '(없음)', 1200)}`);
    } else lines.push('작업 폴더는 git 저장소가 아닙니다.');
    const last = (run.criteria || []).map(c => `${c.label}: ${c.status}${c.evidence?.at(-1)?.detail ? ` (${cleanLine(c.evidence.at(-1).detail, 160)})` : ''}`);
    lines.push(`마지막 체크 결과:\n${last.join('\n') || '(없음)'}`);
    if (run.lastResult) lines.push(`직전 결과 요약: ${cleanLine(run.lastResult, 600)}`);
    return lines.join('\n');
  },
};
