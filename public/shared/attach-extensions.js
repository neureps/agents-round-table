// 첨부할 수 있는 파일 형식(서버와 화면이 같은 목록을 쓴다): 문서·설정·로그에 더해 코드 파일도 텍스트로 읽어 첨부한다. 크기 상한(파일당 1MB)과 비밀 이름 검사는 그대로다.
export const ATTACH_EXTENSIONS = Object.freeze(['.md', '.txt', '.json', '.yaml', '.yml', '.csv', '.log',
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.py', '.sh', '.rb', '.go', '.rs', '.java', '.kt', '.swift', '.c', '.h', '.cpp', '.hpp', '.sql', '.toml', '.ini', '.html', '.css', '.xml']);
