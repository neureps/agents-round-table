// 「고른 접근 허용」과 「검증 명령 넣기」 단추. 접근을 넓히는 단추는 두 번 눌러야 보낸다(결정 카드의 확인과 같다).
import { api, toast } from '../shared/api.js';
import { refresh } from '../lib/bus.js';
import { armButton, disarmButton, CONFIRM_MS } from '../lib/confirm-button.js';
import { planCandidateSaved } from './decision-card.js';
import { loadAutonomy, autonomyStateOf } from './autonomy-policy.js';
import { autonomyDirty } from './render-autonomy-policy.js';
import { t } from '../i18n/index.js';

let armed = null;      // 화면이 다시 그려져 단추가 새로 만들어져도 두 번째 클릭이 이어지게 모듈에 둔다

async function allow(button) {
  const box = button.closest('[data-access-offer]'), projectId = button.dataset.accessAllow, digest = button.dataset.accessDigest;
  const picks = [...box.querySelectorAll('[data-access-pick]')].filter(input => input.checked).map(input => Number(input.dataset.accessPick));
  const policy = button.closest('[data-autonomy-card]') ? autonomyStateOf(projectId) : null;
  if (policy && autonomyDirty(policy)) { toast(t('decisions.access.saveFirst'), true); return; }
  if (!picks.length) { toast(t('decisions.access.pickOne'), true); return; }
  const key = JSON.stringify([projectId, digest, picks]);
  // 보이는 「확인」을 누른 두 번째 클릭만 보낸다: 화면이 다시 그려져 확인 표시가 없는 단추는 첫 클릭으로 다시 본다.
  if (armed?.key !== key || button.dataset.armed !== '1' || Date.now() >= armed.until) {
    armed = { key, until: Date.now() + CONFIRM_MS };
    armButton(button, t('decisions.access.hint'), { action: t('common.confirm.allow'), onCancel: () => { armed = null; } });
    return;
  }
  armed = null;disarmButton(button);button.disabled = true;
  try {
    const done = await api(`/projects/${encodeURIComponent(projectId)}/autonomy-policy/allow-needs`, { digest, picks });
    toast(done.manual?.length ? t('quiet.record.toast.addedManual') : t('decisions.access.done'));
    if (autonomyStateOf(projectId)) await loadAutonomy(projectId, { force: true });
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
  try { await refresh(); } catch { /* 화면 갱신 실패는 처리 결과와 무관하다 */ }
}
async function addVerify(button) {
  const card = button.closest('[data-plan-digest]'), index = button.dataset.planVerifyAdd, command = button.dataset.command;
  button.disabled = true;
  try {
    const saved = await api(`/projects/${encodeURIComponent(button.dataset.planProject)}/intake/plan-candidate/${encodeURIComponent(index)}`,
      { planDigest: card.dataset.planDigest, verifyCommand: command });
    const field = card.querySelector(`[data-plan-verify="${CSS.escape(index)}"]`);
    if (field) field.defaultValue = field.value = command;
    if (saved?.digest) { card.dataset.planDigest = saved.digest;planCandidateSaved(card, index, saved.digest); }
    toast(t('chat.plan.candidateSaved'));
    await refresh();
  } catch (error) { toast(error.message, true); }
  finally { button.disabled = false; }
}
document.addEventListener('click', event => {
  const grant = event.target.closest?.('[data-access-allow]'), verify = event.target.closest?.('[data-plan-verify-add]');
  if (grant) void allow(grant);
  else if (verify) void addVerify(verify);
});
