// 완료 조건의 개정 표지: 조건 내용이 바뀌면 달라지는 해시(수동 확인 답이 본 조건을 가리키는 데 쓴다).
import { hash } from '../core/util.js';

export const criterionRevision = criterion => hash(JSON.stringify(criterion));
