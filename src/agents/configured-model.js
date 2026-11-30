// 카탈로그가 비어 있는 공급자(Gemini)의 "현재 설정된 모델 이름"을 로컬 설정 파일에서 읽는다(읽기만, 모델 호출 0회).
// 파일 안의 다른 값은 읽어도 내보내지 않는다: 돌려주는 것은 모델 이름 하나(형식 검사를 통과한 것)뿐이고 경로는 어떤 응답에도 없다.
// 파일이 없거나 크거나 링크이거나 형식이 맞지 않으면 null이다(칩이 없다).
import { constants, closeSync, fstatSync, openSync, readSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MODEL_NAME = /^[a-z0-9][a-z0-9._-]{0,60}$/i;
const MAX_BYTES = 128 * 1024;
const readSmall = file => {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);      // FIFO를 열다 멈추지 않는다
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > MAX_BYTES) return null;
    const buffer = Buffer.alloc(info.size);
    readSync(fd, buffer, 0, info.size, 0);
    return buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
};
// Gemini CLI: ~/.gemini/settings.json의 model(문자열) 또는 model.name.
export function geminiModel(text) {
  try {
    const data = JSON.parse(text);
    return typeof data?.model === 'string' ? data.model : typeof data?.model?.name === 'string' ? data.model.name : null;
  } catch {
    return null;
  }
}
const READERS = { gemini: ['.gemini/settings.json', geminiModel] };      // Codex는 모델 목록이 카탈로그에 있어 읽지 않는다
// 30초 캐시: 화면 상태를 읽을 때마다 파일을 다시 읽지 않는다. fresh로 건너뛴다(시험용).
const cache = new Map();
export function configuredModel(provider, { home = os.homedir(), fresh = false } = {}) {
  const found = READERS[provider];
  if (!found) return null;
  const key = `${home}\0${provider}`, hit = cache.get(key);
  if (!fresh && hit && Date.now() - hit.at < 30000) return hit.value;
  const text = readSmall(path.join(home, found[0])), name = text === null ? null : found[1](text);
  const value = typeof name === 'string' && MODEL_NAME.test(name) ? name : null;
  cache.set(key, { at: Date.now(), value });
  if (cache.size > 20) cache.delete(cache.keys().next().value);
  return value;
}
