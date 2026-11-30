// 목표 만들기·바꾸기: 구현은 goals/goal/ 아래로 나뉘어 있다(create 만들기, change 상태 바꾸기, settings 목표별 설정). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { goalCreate } from './goal/create.js';
import { goalChange } from './goal/change.js';
import { goalSettings } from './goal/settings.js';

export const goals = Object.assign({}, goalCreate, goalChange, goalSettings);
