// 대기 중인 목표 후보의 「빼기」 단추(사이드바·프로젝트 카드 공통).
import { esc } from '../shared/format.js';
import { t } from '../i18n/index.js';
export const dropButton = (projectId, candidateId, title) => `<button type="button" class="quiet drop-candidate" data-drop-candidate="${esc(candidateId)}" data-drop-project="${esc(projectId)}" data-drop-title="${esc(String(title || '').slice(0, 60))}">${t('goals.progress.drop')}</button>`;
