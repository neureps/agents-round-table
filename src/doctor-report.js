import { providerOff } from './agents/providers/commands.js';
import { t } from '../public/i18n/index.js';
// `doctor`의 사람이 읽는 출력(순수 함수): 항목마다 ✓/✗, 없으면 「무엇이 없고 어떻게 설치하는지」 한 줄. JSON은 `doctor --json`.
const NEED = [24, 19];
const NAMES = { claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' };
// 설치 안내는 그릴 때의 언어로 만든다.
const INSTALL = {
  claude: () => t('srvother.doctor.install.claude'),
  codex: () => t('srvother.doctor.install.codex'),
  antigravity: () => t('srvother.doctor.install.antigravity')
};
export function nodeOk(version) {
  const m = /^v?(\d+)\.(\d+)/.exec(String(version || ''));
  return Boolean(m) && (Number(m[1]) > NEED[0] || (Number(m[1]) === NEED[0] && Number(m[2]) >= NEED[1]));
}
export function doctorText({ node, os, dataDir, adapters = [] }) {
  const lines = [t('srvother.doctor.title'), ''];
  lines.push(nodeOk(node) ? `✓ Node ${node}` : t('srvother.doctor.nodeOld', node, NEED.join('.')));
  for (const a of adapters) {
    if (providerOff(a.provider)) { lines.push(t('srvother.doctor.antigravityOff'));continue; }
    const name = `${NAMES[a.provider] || a.provider}${a.provider === 'antigravity' ? t('srvother.doctor.experimental') : ''}`;
    lines.push(a.installed ? `✓ ${name} ${a.version || ''}`.trim() : t('srvother.doctor.missing', name, INSTALL[a.provider]?.() || t('srvother.doctor.checkInstall')));
  }
  const usable = adapters.filter(a => a.installed && a.provider !== 'antigravity').length;
  lines.push('', usable ? t('srvother.doctor.usable', usable) : t('srvother.doctor.none'));
  lines.push(t('srvother.doctor.dataDir', dataDir), t('srvother.doctor.os', os), '', t('srvother.doctor.next'));
  return lines.join('\n');
}
