import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Fault, check } from '../core/util.js';
import { maskSecrets } from '../core/diagnostics.js';

export const LIMITS = Object.freeze({ item: 65536, response: 262144, page: 100, context: 32768, localContext: 12288, externalContext: 4096 });
const scalarCompare = (a, b) => {
  const aa = [...a].map(c => c.codePointAt(0)), bb = [...b].map(c => c.codePointAt(0));
  for (let i = 0; i < Math.min(aa.length, bb.length); i++) if (aa[i] !== bb[i]) return aa[i] - bb[i];
  return aa.length - bb.length;
};
export function canonical(value) {
  if (value === null || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') { check(Number.isSafeInteger(value), 'canonical_number'); return Object.is(value, -0) ? '0' : String(value); }
  if (typeof value === 'string') { check(value.isWellFormed(), 'canonical_unicode'); return JSON.stringify(value); }
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  check(value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value)), 'canonical_type');
  return `{${Object.keys(value).sort(scalarCompare).map(k => `${canonical(k)}:${canonical(value[k])}`).join(',')}}`;
}
export const digest = value => `sha256:${createHash('sha256').update(canonical(value)).digest('hex')}`;
export const bytes = value => Buffer.byteLength(typeof value === 'string' ? value : canonical(value));
export const fail = (code, status = 400) => { throw new Fault(code, status, { code }); };
export function keys(value, allowed, required = allowed) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'object_required');
  check(Object.keys(value).every(k => allowed.includes(k)) && required.every(k => Object.hasOwn(value,k)), 'invalid_fields');
}
export function boundedText(value, max = 8000) {
  check(typeof value === 'string' && value.isWellFormed() && bytes(value) <= max, 'invalid_text');
  check(maskSecrets(value) === value, 'known_secret_in_text');
  return value;
}
export function tokenEncode(value, key) {
  const body = Buffer.from(canonical(value)).toString('base64url');
  return `${body}.${createHmac('sha256',key).update(body).digest('base64url')}`;
}
export function tokenDecode(token, key) {
  if (typeof token !== 'string' || token.length > 4096 || !/^[\w-]+\.[\w-]+$/.test(token)) fail('invalid_cursor');
  const [body, mac] = token.split('.'), actual = Buffer.from(mac,'base64url'), expected = createHmac('sha256',key).update(body).digest();
  if (actual.length !== expected.length || !timingSafeEqual(actual,expected)) fail('invalid_cursor');
  try { return JSON.parse(Buffer.from(body,'base64url').toString('utf8')); } catch { fail('invalid_cursor'); }
}
const FIELDS = ['schemaVersion','sourceInstanceId','projectId','id','revision','scope','lifetime','kind','epistemicStatus','createdAt','updatedAt',
  'facts','hypotheses','changedConditions','nextActions','sourceRefs','verification','applicability','exclusions','supersedes','withdrawn','contentIntegrity','contentHash'];
// One allowlist for owner JSON, connector JSON and Markdown. No raw source objects enter it.
export function shareItem(item) {
  const shown = Object.fromEntries(FIELDS.map(k => [k,structuredClone(item[k])]));
  keys(shown,FIELDS); canonical(shown); check(bytes(shown) <= LIMITS.item,'memory_item_too_large',413);
  return shown;
}
export function memoryHash(item) {
  const { revision, updatedAt, contentHash, ...body } = item;
  return digest(body);
}
export function markdown(bundle) {
  return ['# 프로젝트 기억', '', `출처: ${bundle.sourceInstanceId} / ${bundle.projectId}`, '',
    '참고 기록입니다. 현재 지시·승인·검증 통과를 대신하지 않습니다.', '',
    ...bundle.items.flatMap(i => [`## ${i.kind} · ${i.id} r${i.revision}`, '',
      ...i.facts.map(v => `- 관찰: ${v.text}`), ...i.hypotheses.map(v => `- 가설: ${v.text}`),
      ...(i.changedConditions||[]).map(v => `- 당시 변경 조건(보고): ${v.text}`),
      ...(i.nextActions||[]).map(v => `- 당시 다음 행동 제안(현재 실행 허가 아님): ${v.text}`),
      `- 검증: ${i.verification.state} / ${i.verification.outcome}`, `- 한계: ${i.verification.limitations.join(' / ') || '없음'}`,
      `- 근거: ${JSON.stringify(i.sourceRefs)}`, `- 무결성: ${JSON.stringify(i.contentIntegrity)}`, ''])].join('\n');
}
