// Portable Markdown is reference material. Import always uses the existing intake attachment flow.
import { m } from '../../public/i18n/index.js';
import path from 'node:path';
import { check } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';
import { actorFrom } from '../core/actor.js';
import { inEnglish, projectText, storedText } from '../core/reply-language.js';
import { workModeEnglish } from './intake/spec.js';
const STATUS = { pending: '검증 전', active: '진행 중', verified: '실행 검증 완료', unresolved: '미완 · 확인 필요', skipped: '미완 · 건너뜀', excluded: '범위 제외' };
const FIELD = { outcome: '최종 목표', done: '완료 조건', scope_in: '할 것', scope_out: '하지 않을 것', constraints: '반드시 지킬 제약',
  limits: '실험·시간·비용·재시도 한도', hardware: '환경·장치·GPU', decisions: '판단 재량 범위' };
// 영어 프로젝트의 백로그(다음 작업의 접수에 첨부해 에이전트가 읽는다).
const STATUS_EN = { pending: 'Not verified yet', active: 'In progress', verified: 'Verified by execution', unresolved: 'Unfinished · needs checking', skipped: 'Unfinished · skipped', excluded: 'Excluded from scope' };
const FIELD_EN = { outcome: 'Final goal', done: 'Completion conditions', scope_in: 'To do', scope_out: 'Not to do', constraints: 'Constraints that must be kept',
  limits: 'Limits on experiments, time, cost and retries', hardware: 'Environment, devices and GPU', decisions: 'Room for judgment' };
const stamp = time => new Date(time + 9 * 3600000).toISOString().replace('T', ' ').slice(0, 19) + ' KST';
const one = value => String(value ?? '').replace(/[\r\n\u0000-\u001f]/g, ' ').trim();
export const backlog = {
  exportBacklog(projectId, options = {}) {
    const redact = actorFrom(options).redact;
    const original = this.store.get('projects', projectId);
    check(original?.intake, m('srvgoals.backlog.noIntake'), 404);
    const project = this.syncContinuation(projectId, { force: true }) || original, intake = project.intake;
    const say = (korean, english) => projectText(project, korean, english), english = inEnglish(project);
    const fieldName = key => (english ? FIELD_EN : FIELD)[key], said = (row, field) => storedText(project, row, field);
    const rows = project.continuation?.items || [], runs = this.store.all('runs').filter(r => r.projectId === projectId);
    const privatePaths = [...new Set([intake.folder, ...runs.map(r => r.cwd)].filter(Boolean))].sort((a, b) => b.length - a.length);
    const clean = value => {
      let text = maskSecrets(String(value ?? ''));
      if (redact) {
        for (const folder of privatePaths) text = text.split(folder).join(say(`[폴더:${path.basename(folder)}]`, `[folder:${path.basename(folder)}]`));
        text = text.replace(/(^|[\s(`"'])((?:~\/|\/(?!\/)|[A-Za-z]:[\\/])[^\s`"<>)]+)/gm,
          (_, before, folder) => { const name = folder.split(/[\\/]/).filter(Boolean).at(-1);return say(`${before}[경로:${name || '숨김'}]`, `${before}[path:${name || 'hidden'}]`); });
      }
      return text;
    };
    const none = say('미정', 'Not decided');
    const out = [say(`# ${clean(one(project.name))} · 이어가기 백로그`, `# ${clean(one(project.name))} · Backlog for continuing`), '', say(`기록 시각: ${stamp(this.now())}`, `Recorded at: ${stamp(this.now())}`), '',
      say('> 이 문서는 인수인계 기록입니다. 다른 작업으로 이어받으면 모든 완료·제외·승인은 문서 기록이며 새 실행 승인이나 검증 통과가 아닙니다.',
        '> This document is a handoff record. When other work continues from it, every completion, exclusion and approval in it is only a document record, not a new approval to run or a passed check.'), '',
      say('## 최종 목표와 완료 조건', '## Final goal and completion conditions'), ''];
    for (const key of ['outcome', 'done']) out.push(`### ${fieldName(key)}`, clean(intake.spec?.[key] || say('미정 — 다음 접수에서 확인', 'Not decided — check in the next intake')), '');
    out.push(say('## 반드시 지킬 제약과 범위', '## Constraints and scope that must be kept'), '');
    for (const key of ['scope_in', 'scope_out', 'constraints', 'limits', 'hardware', 'decisions'])
      out.push(`### ${fieldName(key)}`, clean(intake.spec?.[key] || none), '');
    const verified = rows.filter(r => r.status === 'verified'), excluded = rows.filter(r => r.status === 'excluded');
    const pending = rows.filter(r => !['verified', 'excluded', 'superseded'].includes(r.status));
    out.push(say('## 원요청·협의 중인 내용', '## Original request and open discussion'), '', clean(intake.requirement || none), '', say(`접수 상태: ${clean(one(intake.status))}`, `Intake status: ${clean(one(intake.status))}`), '');
    const openQuestions = (intake.questions || []).filter(q => ['open', 'later'].includes(q.status));
    if (openQuestions.length) {
      out.push(say('### 아직 확인할 질문', '### Questions still to be answered'), '');
      for (const q of openQuestions) {
        out.push(`- ${q.blocking ? say('필수', 'Required') : say('확인', 'To check')} / ${q.status === 'later' ? say('보류', 'Put off') : say('미답', 'Unanswered')}: ${clean(one(said(q, 'question')))}`);
        const answer = q.draft?.value || q.answer;
        if (answer) out.push(say(`  - 현재 답(미제출·기록): ${clean(one(answer))}`, `  - Current answer (not sent · record only): ${clean(one(english && q.field === 'workMode' ? workModeEnglish(answer) : answer))}`));
      }
      out.push('');
    }
    out.push(say('## 현재 상태', '## Current status'), '', say(`검증 완료 ${verified.length}개 / 미완 ${pending.length}개 / 범위 제외 ${excluded.length}개`, `Verified ${verified.length} / unfinished ${pending.length} / excluded from scope ${excluded.length}`),
      say(`작업 전체: ${project.completion?.status === 'verified' ? '현재 작업에서 서버가 근거 검증 완료' : '완료 미확정'}`, `Whole work: ${project.completion?.status === 'verified' ? 'the server verified the evidence in the current work' : 'completion not confirmed'}`), '');
    const group = (title, list) => {
      out.push(`### ${title}`, '');
      if (!list.length) out.push(say('- 없음', '- None'), '');
      for (const row of list) {
        out.push(`- **${clean(one(said(row, 'title')))}** — ${(english ? STATUS_EN : STATUS)[row.status] || none}`,
          say(`  - 내용: ${clean(one(row.description) || '미정')}`, `  - Description: ${clean(one(said(row, 'description')) || none)}`), say(`  - 항목 참조: ${clean(one(row.id))}`, `  - Item reference: ${clean(one(row.id))}`));
        if (row.reason) out.push(say(`  - 현재 이유: ${clean(one(row.reason))}`, `  - Current reason: ${clean(one(said(row, 'reason')))}`));
        if (row.exclusion) out.push(say(`  - 제외 이유(이 작업의 범위): ${clean(one(row.exclusion.reason))}`, `  - Reason for exclusion (scope of this work): ${clean(one(said(row.exclusion, 'reason')))}`));
        if (row.runId) out.push(say(`  - 실행 참조: ${clean(one(row.runId))} / version ${row.runVersion || '미정'}`, `  - Run reference: ${clean(one(row.runId))} / version ${row.runVersion || none}`));
        for (const proof of row.verification || []) out.push(say(`  - 근거 참조: 조건 ${clean(one(proof.criterionId))} / ${clean(one(proof.source))}`, `  - Evidence reference: condition ${clean(one(proof.criterionId))} / ${clean(one(proof.source))}`)
          + ` / version ${proof.version} / evidence ${clean(one(proof.evidenceId))}${proof.hash ? ` / SHA256 ${clean(one(proof.hash))}` : ''}`);
        out.push('');
      }
    };
    group(say('완료 기록 (다음 작업에서는 미재검증)', 'Completion records (not verified again in the next work)'), verified);
    group(say('미완·진행·보류', 'Unfinished, in progress and on hold'), pending);
    group(say('이번 범위에서 제외한 기록 (완료 아님)', 'Excluded from this scope (not completed)'), excluded);
    out.push(say('## 다음 할 일', '## Next steps'), '');
    if (pending.length) out.push(...pending.map(row => `- ${clean(one(said(row, 'title')))}: ${clean(one(said(row, 'reason')) || say('새 계획과 실행 승인을 확인', 'Check the new plan and approval to run'))}`));
    else out.push(say('- 다음 목표를 정하거나, 현재 산출물과 완료 범위를 확인합니다.', '- Decide the next goal, or check the current outputs and what has been completed.'));
    if (project.autopilot?.stopped?.reason) out.push(say(`- 자동 진행 보류: ${clean(one(project.autopilot.stopped.reason))}`, `- Auto progress on hold: ${clean(one(said(project.autopilot.stopped, 'reason')))}`));
    if (intake.planDeferred) out.push(say('- 계획 시작 보류: 새 작업에서는 다시 확인하고 승인해야 합니다.', '- Plan start on hold: it has to be checked and approved again in the new work.'));
    out.push('', say('## 산출물·출처·버전', '## Outputs, sources and versions'), '', say(`- 사양 revision: ${intake.revision || 0}`, `- Specification revision: ${intake.revision || 0}`),
      say(`- 작업 폴더: ${clean(intake.folder || '미정')}`, `- Work folder: ${clean(intake.folder || none)}`));
    for (const run of runs) for (const criterion of run.criteria || []) if (criterion.type === 'file')
      out.push(say(`- 산출물: ${clean(one(criterion.path))} / 실행 ${run.id} / 조건 ${criterion.id} / ${criterion.status}`, `- Output: ${clean(one(criterion.path))} / run ${run.id} / condition ${criterion.id} / ${criterion.status}`));
    for (const attachment of intake.attachments || []) out.push(say(`- 자료: ${clean(one(attachment.name))} / SHA256 ${clean(one(attachment.hash) || '미정')}`, `- Material: ${clean(one(attachment.name))} / SHA256 ${clean(one(attachment.hash) || none)}`));
    out.push('', say('## 이어받기', '## How to continue'), '', say('- 이 Markdown을 새 작업의 백로그·참고 자료로 첨부하세요. 자유형식 문서도 사용할 수 있습니다.', '- Attach this Markdown to the new work as its backlog or reference material. Free-form documents can be used too.'),
      say('- 미정인 값만 확인하고 현재 계획을 새로 승인합니다. 과거 허용·승인·완료 기록은 자동 적용하지 않습니다.', '- Check only the undecided values and approve the current plan anew. Past permissions, approvals and completion records are not applied automatically.'),
      say('- 비밀번호·토큰·키나 대화 전문은 이 문서에 보관하지 않습니다.', '- Passwords, tokens, keys and full conversations are not kept in this document.'), '');
    const markdown = clean(out.join('\n'));
    check(Buffer.byteLength(markdown) <= 1024 * 1024, m('srvgoals.backlog.tooBig'), 413);
    const note = m('srvgoals.backlog.note');
    return { name: `backlog-${project.id}-${new Date(this.now() + 9 * 3600000).toISOString().slice(0, 10)}.md`, markdown,
      note: String(note), noteMsg: note };
  }
};
