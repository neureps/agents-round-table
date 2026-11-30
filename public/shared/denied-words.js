// 거절된 접근을 쉬운 말로: [글 키, 값] 목록. 경로를 「거절된 명령」으로 보이지 않게 도구 종류(없으면 모양)로 나눈다.
const READ = new Set(['read', 'glob', 'grep', 'ls', 'view', 'read_file', 'list_directory']);
const NET = new Set(['webfetch', 'websearch', 'web_fetch', 'web_search']);
export function deniedWords({ commands = [], items = [] } = {}) {
  return commands.map(value => {
    const tool = String(items.find(item => item.original === value)?.tool || '').toLowerCase();
    const kind = READ.has(tool) || (!tool && /^[~/]\S*$/.test(value)) ? 'read' : NET.has(tool) ? 'net' : 'command';
    return [`goals.denied.${kind}`, value];
  });
}
