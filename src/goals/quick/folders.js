// 빠른 시작의 최근 폴더·목표 문장과 폴더 토큰.
import path from 'node:path';
import { hash } from '../../core/util.js';

export const quickFolders = {
  // 최근에 쓴 작업 폴더(목표·에이전트의 폴더, 최근 순). 빠른 시작이 받는 folder는 이 목록 안의 값뿐이다.
  recentFolders(fallback, limit = 50) {
    const rows = [...this.store.all('runs'), ...this.store.all('sessions')].filter(x => x.cwd).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const all = [...new Set([...rows.map(x => x.cwd), ...(fallback ? [fallback] : [])])];
    return all.filter(folder => this.folderAllowed(folder)).slice(0, limit);      // 지금 규칙으로 거절될 폴더는 칩·목록에서 뺀다
  },
  // Managed roots (including roots in old project records) are never generic public choices.
  publicRecentFolders(fallback, limit = 50) {
    const roots = [process.env.ROUNDTABLE_MANAGED_ROOT, ...(this.store.get('meta', 'managed-folder-roots')?.managedRoots || []),
      ...this.store.all('projects').map(p => p.intake?.managedFolder?.root)]
      .filter(root => typeof root === 'string' && path.isAbsolute(root)).map(root => path.resolve(root));
    return this.recentFolders(fallback, Number.MAX_SAFE_INTEGER).filter(folder => {
      const resolved = path.resolve(folder);
      return !roots.some(root => resolved === root || resolved.startsWith(root + path.sep));
    }).slice(0, limit);
  },
  // 최근 목표 문장 최대 n개(같은 문장은 한 번만). 상세 설명이 있으면 그것을, 없으면 제목을 쓴다.
  recentGoalTexts(limit = 3) {
    const rows = [...this.store.all('runs')].sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    return [...new Set(rows.map(run => String(run.description || run.goal || '').trim()).filter(Boolean))].slice(0, limit).map(value => value.slice(0, 2000));
  },
  // 공개 주소에는 폴더 전체 경로를 내보내지 않는다: 폴더 이름과 이 프로그램 실행 동안만 유효한 임시 ID만 준다(로컬은 경로 그대로).
  folderToken(folder) {
    return `f-${hash(`${this.folderSalt}\0${folder}`).slice(0, 16)}`;
  },
};
