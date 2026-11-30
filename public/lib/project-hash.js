// 해시 #project/<id>(뒤에 /intake·/activity가 없는 주소): 북마크·다른 탭에서 연 링크가 그 프로젝트 화면으로 가게 한다(결함 126).
const HASH = /^#project\/([A-Za-z0-9-]{1,80})\/?$/;
export const projectFromHash = hash => HASH.exec(String(hash || ''))?.[1] ?? null;
// 처리했으면 true. 있는 프로젝트면 open(id), 없는 프로젝트면 home().
export function routeProjectHash({ hash, projects, open, home }) {
  const id = projectFromHash(hash);
  if (id === null) return false;
  if ((projects || []).some(project => project.id === id)) open(id);
  else home();
  return true;
}
