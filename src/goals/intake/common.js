// 접수 모듈들이 함께 쓰는 값.



export const kstDate = at => new Date(at).toLocaleString('sv-SE', { timeZone: 'Asia/Seoul' }).slice(0, 10);

