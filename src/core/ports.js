// 예약 서버·합류·관측 listener의 기본 포트(결함 D45). 운영 데이터 폴더에서는 예전 고정값을 그대로 쓰고, 다른 데이터 폴더(시험·임시 서버)에서는
// 운영과 같은 주소에 붙으려 하지 않도록 OS가 고르는 포트(0)를 쓴다. 환경변수로 직접 정하면 그 값이 먼저다.
import path from 'node:path';
import { defaultDataDirectory, msgError } from './util.js';
import { m } from '../../public/i18n/index.js';

export const PORT_ENV = Object.freeze({ resource: 'ROUNDTABLE_RESOURCE_PORT', join: 'ROUNDTABLE_JOIN_PORT', observation: 'ROUNDTABLE_OBSERVATION_PORT' });
const FIXED = Object.freeze({ resource: 4320, join: 4321, observation: 4318 });

export function defaultPort(kind, env = process.env) {
  const name = PORT_ENV[kind];
  if (!name) throw msgError(m('srvother.port.unknownKind', String(kind)));
  const raw = env[name];
  if (raw !== undefined && raw !== '') {
    const port = Number(raw);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw msgError(m('srvother.port.invalid', name));
    return port;
  }
  const dir = env.ROUNDTABLE_DATA_DIR ? path.resolve(env.ROUNDTABLE_DATA_DIR) : null;
  return dir && dir !== path.resolve(defaultDataDirectory()) ? 0 : FIXED[kind];
}
