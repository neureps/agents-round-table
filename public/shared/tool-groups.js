// 도구 호출의 종류와 에이전트 설명 글의 첫 문장(서버의 진행 표시와 화면의 묶음 줄이 같이 쓴다).
const KINDS = { Write: 'write', Edit: 'write', MultiEdit: 'write', NotebookEdit: 'write', Read: 'read', Glob: 'read', Grep: 'read', Bash: 'command' };
export const toolKind = tool => (Object.hasOwn(KINDS, tool) ? KINDS[tool] : 'other');
// 설명 글의 첫 문장(120자). JSON·코드·표처럼 설명이 아닌 글은 비운다.
export function noteSentence(text) {
  const line = String(text ?? '').split('\n').map(s => s.trim()).find(Boolean) || '';
  if (!line || /^(```|\{|\[|\||<)/.test(line)) return '';
  const plain = line.replace(/^#+\s*|^[-*]\s+|\*\*|`/g, '').trim();
  const end = plain.search(/(?<=[.!?。])\s|(?<=다\.)/);
  return (end > 0 ? plain.slice(0, end) : plain).replace(/[:：]$/, '').slice(0, 120);
}
// 흔한 명령을 말로: 첫 명령(&&·;·| 앞)의 낱말로 고른다. 모르는 명령은 'other'.
const COMMANDS = [[/^(ls|find|tree|pwd)\b/, 'browse'], [/^(cat|head|tail|less|wc|grep|rg|sed -n)\b/, 'read'], [/^(npm|pnpm|yarn) (test|run test\S*)\b|^(node --test|pytest|vitest|jest)\b/, 'test'], [/^(npm|pnpm|yarn) run build\b/, 'build'],
  [/^(npm|pnpm|yarn) run (check|lint|typecheck)\b|^(tsc|eslint)\b|^node --check\b/, 'check'], [/^(npm|pnpm|yarn) (install|i|ci|add)\b/, 'install'], [/^git (status|diff|log|show)\b/, 'changes'], [/^git (add|commit)\b/, 'commit'], [/^(npm|pnpm|yarn) run\b/, 'script'], [/^(node|python3?)\b/, 'script'], [/^mkdir\b/, 'folder']];
export const commandKind = command => {
  const first = String(command ?? '').trim().replace(/^cd [^&;|]+(&&|;)\s*/, '').split(/\s*(?:&&|\|\||;|\|)\s*/)[0];
  return COMMANDS.find(([pattern]) => pattern.test(first))?.[1] || 'other';
};
// 작업 폴더 안의 절대 경로를 상대 경로로(폴더 자체는 「.」). 다른 경로는 그대로.
export const relativeTo = (text, cwd) => {
  const root = String(cwd ?? '').replace(/\/+$/, '');
  return root.length > 1 ? String(text ?? '').split(`${root}/`).join('').split(root).join('.') : String(text ?? '');
};
