// 작업 폴더 때문에 보내지 못한 실패인지(서버의 접수 처리와 접수 화면이 함께 쓴다). 새 실패는 code가 'work_folder_invalid'이고, 문장 비교는 code가 없는 옛 기록을 위한 것이다.
export const WORK_FOLDER_FAILURES = Object.freeze(['관리 작업 폴더와 전달 경로가 일치하지 않습니다', '작업 폴더 확인 실패', '선택한 작업 폴더와 총괄 에이전트의 폴더가 일치하지 않습니다']);
export const workFolderFailure = reason => WORK_FOLDER_FAILURES.some(sentence => String(reason || '').includes(sentence));
