// 새 버전 알림 배너. 모달 창이 열려 있으면 창 밖의 요소는 보여도 눌리지 않으므로(결함 122) 맨 위 모달 창 안으로 옮기고, 닫히면 문서로 되돌린다.
const watched = new WeakMap();
export function showNewVersion(on, { label = '', reload, doc = document } = {}) {
  let el = doc.getElementById('new-version');
  if (!on) {
    watched.get(doc)?.disconnect();
    watched.delete(doc);
    el?.remove();
    return;
  }
  if (!el) {
    el = doc.createElement('button');
    el.id = 'new-version';
    el.type = 'button';
    el.className = 'home-banner';
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;width:100%;z-index:50;margin:0';
    el.textContent = label;
    el.addEventListener('click', () => reload());
  }
  const place = () => {
    const modals = [...doc.querySelectorAll('dialog:modal')], host = modals.at(-1) ?? doc.body;
    if (el.parentNode !== host) host.append(el);
  };
  place();
  const Observer = doc.defaultView?.MutationObserver;
  if (Observer && !watched.has(doc)) {
    const observer = new Observer(place);
    observer.observe(doc.body, { subtree: true, attributes: true, attributeFilter: ['open'] });
    watched.set(doc, observer);
  }
}
