// 실행 검증과 문서 기록을 구분해 표시한다.
import { esc } from '../shared/esc.js';
import { planPosition, extraText } from './render-progress.js';
import { t } from '../i18n/index.js';
// 값은 읽을 때 화면 언어로 만든다.
const LABEL = Object.freeze(Object.defineProperties({}, Object.fromEntries(['pending', 'active', 'verified', 'skipped', 'unresolved', 'excluded']
  .map(id => [id, { enumerable: true, get: () => t(`decisions.continue.status.${id}`) }]))));
export function renderContinuation(project, { embedded = false, runs = [] } = {}) {
  const ledger = project?.continuation;
  if (!ledger) return '';
  const done = ledger.items.filter(i => i.status === 'verified').length, excluded = ledger.items.filter(i => i.status === 'excluded').length;
  const position = planPosition(project, runs);      // 계획이 있으면 위쪽 안내·사이드바와 같은 숫자다
  const rows = ledger.items.map(i => `<li><strong>${esc(i.title)}</strong> <span class="pill">${esc(LABEL[i.status] || i.status)}</span>`
    + `${i.runId ? ` <button type="button" class="quiet" data-run="${esc(i.runId)}">${t('decisions.continue.runEvidence')}</button>` : ''}`
    + `${i.exclusion ? `<p class="hint">${t('decisions.continue.excludedWhy', esc(i.exclusion.reason))}</p>` : ''}</li>`).join('');
  const final = project.completion?.status === 'verified';
  if (final && !embedded) return '';
  const files = new Map();
  for (const row of ledger.items.filter(item => item.status === 'verified')) {
    const run = runs.find(r => r.projectId === project.id && r.id === row.runId && r.version === row.runVersion);
    for (const criterion of run?.criteria || []) {
      const proof = criterion.evidence?.at(-1);
      if (run.status !== 'completed' || criterion.type !== 'file' || criterion.status !== 'passed' || proof?.source !== 'file' || !proof.passed || proof.version !== run.version || !proof.hash
        || !criterion.path || criterion.path.split(/[\\/]/).some(part => !part || part.startsWith('.'))) continue;
      const key = `${run.id}:${criterion.id}`;
      files.set(key, { file: criterion.path, runId: run.id, criterionId: criterion.id });
    }
  }
  const artifacts = [...files.values()].map(({file, runId, criterionId}) => `<li>${esc(file)} <button type="button" class="quiet" data-run="${esc(runId)}">${t('decisions.continue.artifactEvidence')}</button> `
    + `<a href="/api/projects/${encodeURIComponent(project.id)}/runs/${encodeURIComponent(runId)}/artifacts/${encodeURIComponent(criterionId)}">${t('decisions.continue.download')}</a></li>`);
  const actions = `<p class="hint">${t('decisions.continue.backlogHelp')}</p><div class="work-actions"><button type="button" data-backlog-export="${esc(project.id)}">${t('decisions.continue.export')}</button>`
    + `<button type="button" class="quiet" data-backlog-import="${esc(project.id)}">${t('decisions.continue.import')}</button></div>`;
  return `${embedded ? '<div class="work-result">' : '<section class="card continuation-card">'}`
    + (embedded ? '' : `<h2>${t('decisions.continue.heading')}</h2>`)
    + `<p>${position ? t('decisions.continue.counts', position.done, position.total, excluded) : t('decisions.continue.counts', done, ledger.items.length - excluded, excluded)}${position?.extra ? ` · ${esc(extraText(position.extra))}` : ''}</p>`
    + (artifacts.length ? `<h3>${t('decisions.continue.outputs')}</h3><ul>${artifacts.join('')}</ul>` : (final ? `<p class="hint">${t('decisions.continue.noOutputs')}</p>` : ''))
    + `${project.completionProposal?.blockers?.length ? `<p class="warning-box">${t('decisions.continue.blockers', esc(project.completionProposal.blockers.join(' / ')))}</p>` : ''}`
    + `<details class="advanced-fold" data-adv="continuation-${esc(project.id)}"><summary>${t('decisions.continue.items')}</summary><ul class="continuation-items">${rows}</ul>`
    + (ledger.documentRecords?.length ? `<p class="hint">${t('decisions.continue.documents')}</p>` : '')
    + `</details>${actions}${embedded ? '</div>' : '</section>'}`;
}
