// 방해금지 가드: 배관 복구와 끝없는 실행 보호 조건(설계 §3-1, §5, §11). 모두 방해금지가 running일 때만 적용한다(꺼져 있으면 일반 모드 그대로).
// 구현은 goals/quiet/ 아래로 나뉘어 있다(tick, recovery/{uncertain,resume,heal}, guards/limits, rest, format-gate, remaining-work, checkpoint). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { quietTick } from './quiet/tick.js';
import { quietRecoveryUncertain } from './quiet/recovery/uncertain.js';
import { quietRecoveryResume } from './quiet/recovery/resume.js';
import { quietRecoveryHeal } from './quiet/recovery/heal.js';
import { quietGuardsLimits } from './quiet/guards/limits.js';
import { quietRest } from './quiet/rest.js';
import { quietFormatGate } from './quiet/format-gate.js';
import { quietRemainingWork } from './quiet/remaining-work.js';
import { quietCheckpoint } from './quiet/checkpoint.js';
import { quietDeferred } from './quiet/deferred.js';
export { takeCheckpoint, quietCheckpointRef } from './quiet/checkpoint.js';
export { failureKey, failureCategory } from './quiet/guards/limits.js';
export { BACKOFF_MS, HEAL_STEPS } from './quiet/constants.js';

export const quietGuard = Object.assign({}, quietTick, quietRecoveryUncertain, quietRecoveryResume, quietRecoveryHeal, quietGuardsLimits, quietRest, quietFormatGate, quietRemainingWork, quietCheckpoint, quietDeferred);
