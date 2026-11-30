// 클릭 처리기를 기능별로 등록하는 곳(F5). 기능마다 createClicks(이름)으로 규칙 목록을 만들고, app.js의 문서 클릭 처리기가
// 자기 차례에 handle(el)을 부른다. 규칙은 등록한 순서대로 보고 처음 맞는 것 하나만 실행한다(예전의 if 사슬과 같다).
// 같은 key를 두 번 등록하면 경고한다(같은 속성을 여러 파일이 처리하던 문제를 개발 중에 잡기 위해서다).
const seen = new Map();
export function createClicks(name) {
  const rules = [];
  return {
    name,
    // key: 규칙 이름(속성과 값), match(el): 맞는지, run(el): 처리(async 가능)
    on(key, match, run) {
      const owner = seen.get(key);
      if (owner) console.warn(`[actions] ${key}는 이미 ${owner}에서 등록했습니다(${name}).`);
      else seen.set(key, name);
      rules.push({ key, match, run });
      return this;
    },
    // 맞는 규칙이 있으면 실행하고 true, 없으면 false
    async handle(el) {
      for (const rule of rules) {
        if (!rule.match(el)) continue;
        await rule.run(el);
        return true;
      }
      return false;
    },
    keys: () => rules.map(rule => rule.key)
  };
}
