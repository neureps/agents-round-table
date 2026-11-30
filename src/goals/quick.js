// 빠른 시작: 구현은 goals/quick/ 아래로 나뉘어 있다(folders 최근 폴더, roles 역할 유도, goal 목표 만들기). 이 파일은 Engine에 붙이는 묶음과 옛 import 경로의 재내보내기다.
import { quickFolders } from './quick/folders.js';
import { quickRoles } from './quick/roles.js';
import { quickGoalFlow } from './quick/goal.js';

export const quickGoals = Object.assign({}, quickFolders, quickRoles, quickGoalFlow);
