// 시작 구성 미리보기(서버 quickPlan)를 받아 ui.plans에 둔다. 같은 입력은 한 번만 묻고, 받으면 화면을 다시 그린다. 모델은 부르지 않는다.
import { api } from '../shared/api.js';
import { ui } from '../ui.js';

ui.plans ??= {};
const asked = new Set();
let generation = 0;
export function clearPlans() { generation++; ui.plans = {}; asked.clear(); }
// items 중 planInput이 있는 결정 항목의 구성을 아직 못 받았으면 요청한다. onLoad: 받은 뒤 다시 그리는 함수.
export function loadPlans(items, onLoad) {
  for (const item of items || []) {
    if (!item.planInput) continue;
    const key = JSON.stringify(item.planInput);
    if (ui.plans[key] || asked.has(key)) continue;
    const current = generation;
    asked.add(key);
    api('/goals/quick/plan', item.planInput).then(plan => { if (current === generation) ui.plans[key] = plan; },
      error => { if (current === generation) ui.plans[key] = { error: error.message }; })
      .finally(() => { if (current === generation) { asked.delete(key); onLoad?.(); } });
  }
}
