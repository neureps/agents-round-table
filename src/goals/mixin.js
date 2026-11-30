// 엔진의 메서드를 기능별 모듈에서 Engine.prototype으로 붙인다. 같은 이름을 두 번 붙이면 시작할 때 바로 실패한다.
export function mixin(target, ...modules) {
  for (const methods of modules) for (const [name, method] of Object.entries(methods)) {
    if (Object.hasOwn(target.prototype, name)) throw new Error(`중복 메서드: ${name}`);
    Object.defineProperty(target.prototype, name, { value: method, writable: true, configurable: true });
  }
}
