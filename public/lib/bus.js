// 화면이 「상태를 다시 읽기」와 「화면 바꾸기」를 부르는 곳. 화면 모듈은 core.js(모든 화면을 import하는 조립 모듈)를 import하지 않고 여기를 쓴다.
// core.js가 시작할 때 실제 구현을 provide로 넣는다. 그래서 화면 → core → 화면 순환이 없다(F3).
import { t } from '../i18n/index.js';
const impl = {
  refresh: () => Promise.reject(new Error(t('settings.bus.notReady'))),
  view: () => {}
};
export const refresh = () => impl.refresh();
export const view = name => impl.view(name);
// core.js가 한 번 부른다: { refresh, view }
export function provide(next) { Object.assign(impl, next); }
