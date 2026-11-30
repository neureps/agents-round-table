// 요청에서 요청 주체를 만든다. 모양·상수·어댑터는 core/actor.js에 있다(도메인이 web/을 import하지 않도록).
export { actorOf, requireLocal, LOCAL_ACTOR, PUBLIC_ACTOR, actorFrom } from '../core/actor.js';
