// 프로젝트 화면 모듈들이 함께 쓰는 값.
import { effectiveFilter } from '../render-home.js';
import { ui } from '../../ui.js';

// 선택한 표시 기기 필터를 적용한다.
export const nodeFilter=()=>effectiveFilter(ui.nodeFilter);
