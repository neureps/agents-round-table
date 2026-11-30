import test from 'node:test';
import assert from 'node:assert/strict';
import { renderIntakePage, sendState } from '../public/views/render-intake-page.js';
import { renderDecisionCard } from '../public/views/render-decisions.js';

// WO-10g 접수 페이지(순수 함수): 이번 회차 질문 전부, 초안 표시, 제안 라벨, 보내기 규칙, 지난 회차 접힘, 단계 카드.
const q = (over = {}) => ({ id: 'q1', field: 'scope_in', question: '어떤 오류인가요?', why: '고칠 범위', options: ['전부', '일부'], recommended: '일부',
  recommendedSource: '일반 기본값', blocking: false, status: 'open', round: 1, ...over });
const project = (questions, over = {}) => ({ id: 'p1', name: 'Album', intake: { status: 'waiting', requirement: '요구 <b>원문</b>', round: 1, questions, spec: {},
  sources: {}, ...over } });

test('every open question of the round is listed with chips, a typed box, recommendation and the suggest button; blocking is marked', () => {
  const html = renderIntakePage(project([q(), q({ id: 'q2', question: '완료 조건은?', blocking: true, options: [], recommended: null })]));
  assert.equal((html.match(/data-intake-question=/g) || []).length, 2, 'all questions at once');
  assert.match(html, /data-intake-pick="q1" data-value="전부" aria-pressed="false"/);
  assert.match(html, /총괄 추천: <strong>일부<\/strong> · 근거 일반 기본값/);
  assert.match(html, /data-intake-rec="q1"/);
  assert.equal(/data-intake-rec="q2"/.test(html), false, 'no recommendation, no button');
  assert.match(html, /<span class="badge danger">꼭 필요<\/span>/);
  assert.equal(/data-intake-later="q2"/.test(html), false, 'a blocking question cannot be postponed');
  assert.match(html, /data-intake-later="q1"/);
  assert.match(html, /총괄에게 제안 받기<\/button>/);
  assert.match(html, /회차 1 · 이번 회차 질문 2개 · 답해 둔 0개 · 꼭 필요한 질문 1개 남음/);
  assert.match(html, /요구사항 원문/);
});

test('drafts: the picked chip is pressed, typed text is kept in the box, a postponed one says so, a draft can be cleared', () => {
  const html = renderIntakePage(project([q({ draft: { value: '일부', by: 'option' } }),
    q({ id: 'q2', question: '제약은?', options: [], draft: { value: '서버 금지', by: 'typed' } }),
    q({ id: 'q3', question: '시간은?', draft: { later: true } })]), { typed: { q2: '아직 저장 안 한 글' } });
  assert.match(html, /data-value="일부" aria-pressed="true"/);
  assert.match(html, /<textarea[^>]*data-intake-text="q2"[^>]*>아직 저장 안 한 글<\/textarea>/, 'unsaved text wins over the saved draft');
  assert.match(html, /나중으로 미룸/);
  assert.equal((html.match(/data-intake-clear=/g) || []).length, 3);
  assert.match(html, /저장됨.*「진행」을 누르기 전까지 바꿀 수 있습니다/);
});

test('sending: disabled while a required question has no draft, the label says how many optional ones go to later', () => {
  const only = project([q({ id: 'a', blocking: true }), q({ id: 'b' }), q({ id: 'c' })]);
  const blocked = renderIntakePage(only);
  assert.match(blocked, /data-intake-submit disabled/);
  assert.match(blocked, /꼭 필요한 질문 1개 남음/);
  const ready = project([q({ id: 'a', blocking: true, draft: { value: 'x', by: 'typed' } }), q({ id: 'b' }), q({ id: 'c', draft: { later: true } })]);
  assert.match(renderIntakePage(ready), /data-intake-submit>진행\(총괄에게 보내기\) \(답하지 않은 1개는 나중으로\)/);
  const all = project([q({ draft: { value: '일부', by: 'option' } })]);
  assert.match(renderIntakePage(all), /data-intake-submit>진행\(총괄에게 보내기\)<\/button>/);
  assert.deepEqual([sendState(all.intake).canSend, sendState(only.intake).canSend, sendState(only.intake).blocking.length], [true, false, 1]);
});

test('suggestions are labelled as reference only, escaped, and the button has no count and follows the in-flight state', () => {
  const html = renderIntakePage(project([q({ suggestions: [{ id: 's', text: '<img src=x onerror=1> 일부를 권합니다', at: 1, round: 1 }] })]));
  assert.match(html, /총괄 제안 · 근거 아님 · 지시 아님/);
  assert.equal(html.includes('<img'), false);
  assert.match(html, /data-intake-suggest="q1">총괄에게 제안 받기<\/button>/, 'no n/3 count: there is no limit');
  assert.doesNotMatch(html, /회차 \d+\/\d+/, 'and no round limit is shown');
  assert.match(html, /data-intake-finish>이대로 확정\(사양 검토로\)/, 'the user can always finish');
  const busy = renderIntakePage(project([q({ suggesting: { at: 1 } })]));
  assert.match(busy, /data-intake-suggest="q1" disabled/);
  assert.match(busy, /제안을 만드는 중입니다/);
  assert.match(renderIntakePage(project([q({ suggestError: '보내지 못했습니다 <i>' })])), /제안을 받지 못했습니다: 보내지 못했습니다 &lt;i&gt;/);
});

test('past rounds are read-only folds above nothing editable; the stage cards come from the decision items; other states show their own panel', () => {
  const past = [q({ id: 'old', question: '지난 질문', status: 'answered', answer: '지난 답', round: 1 }),
    q({ id: 'old2', question: '미룬 질문', status: 'later', round: 1 }),
    q({ id: 'now', round: 2 })];
  const html = renderIntakePage(project(past, { round: 2 }));
  assert.match(html, /<details[^>]*intake-past[^>]*><summary>1회차 질문과 답<\/summary>/);
  assert.match(html, /내 답: 지난 답/);
  assert.equal(html.includes('data-intake-pick="old"'), false);
  const review = renderIntakePage(project([], { status: 'review', spec: { outcome: '결과' } }),
    { items: [{ id: 'intake:p1:review:3', projectId: 'p1', kind: 'intakespec', title: 'Album', here: true, who: '총괄', detail: '사양', summary: 's',
      options: [{ id: 'confirm', label: '사양 확정', text: 'none' }], pageOnly: true }] });
  assert.match(review, /data-decision-option="confirm"/, 'embedded: the whole decision card');
  assert.match(review, /class="spec-table"/);
  assert.match(renderIntakePage(project([], { status: 'asking' })), /질문을 만드는 중입니다/);
  assert.match(renderIntakePage({ id: 'x' }), /접수 중인 프로젝트가 아닙니다/);
  assert.match(renderIntakePage(project([], { status: 'confirmed' })), /<summary>사양 전체 보기<\/summary>/);
});

test('in the decision box an intake item is a summary line and one button to the page; the options stay in the data for voice', () => {
  const item = { id: 'intake:p1:round:1', projectId: 'p1', kind: 'intakeround', title: 'Album', here: true, who: '총괄', pageOnly: true,
    summary: '새 프로젝트 "Album"의 세부사항을 협의할 차례입니다.', detail: '0/2 답함', options: [{ id: 'submit', label: '답 보내기', text: 'none' }] };
  const box = renderDecisionCard(item);
  assert.match(box, /data-open-intake="p1">세부사항 협의하기/);
  assert.match(box, /세부사항을 협의할 차례입니다/);
  assert.equal(box.includes('data-decision-option'), false, 'no option buttons in the box');
  assert.match(renderDecisionCard({ ...item, kind: 'intakesetup' }), />총괄과 폴더 고르기</);
  assert.match(renderDecisionCard(item, { embedded: true }), /data-decision-option="submit"/);
  assert.equal(item.options.length, 1);
});

test('a stopped intake shows the real reason, the next step, the lead used, denied tools and the masked reply excerpt (escaped), with the retry card and ' +
  'the editor next to it', () => {
  const failure = { status: 'refused', reason: '총괄이 파일을 읽으려다 거절됐고(Read plan.md <b>) 쓸 수 있는 회신이 없습니다.', hint: '그 파일을 작업 폴더 안으로 복사한 뒤 다시 시도하세요.',
    excerpt: '회신 앞부분 <script>x</script>', denials: [{ tool: 'Read', target: 'plan.md' }], lead: { provider: 'claude', model: 'opus', effort: 'medium' } };
  const stopped = project([], { status: 'failed', error: failure.reason, failure });
  const html = renderIntakePage(stopped);
  assert.match(html, /<h2>질문 만들기가 멈췄습니다<\/h2>/);
  assert.match(html, /총괄이 파일을 읽으려다 거절됐고\(Read plan\.md &lt;b&gt;\)/);
  assert.match(html, /<strong>다음 할 일:<\/strong> 그 파일을 작업 폴더 안으로 복사한 뒤 다시 시도하세요\./);
  assert.match(html, /거절된 도구: Read plan\.md/);
  assert.match(html, /선택한 총괄: claude \/ opus · 추론 강도 medium/);
  assert.match(html, /<summary>총괄 회신 보기<\/summary><pre class="prewrap">회신 앞부분 &lt;script&gt;x&lt;\/script&gt;<\/pre>/);
  assert.equal(html.includes('<script>'), false);
  assert.match(html, /data-requirement-edit>요구사항 고치기/);
  const editing = renderIntakePage(stopped, { requirementDraft: '고치는 중 <i>' });
  assert.match(editing, /<textarea[^>]*data-requirement-text>고치는 중 &lt;i&gt;<\/textarea>/);
  assert.match(editing, /data-requirement-save>저장<\/button>/);
  assert.match(editing, /data-requirement-save="retry">저장하고 다시 시도/);
  assert.match(editing, /data-requirement-cancel>취소/);
  const waiting = renderIntakePage(project([q()]), { requirementDraft: 'x' });
  assert.equal(waiting.includes('data-requirement-save="retry"'), false, 'the retry button is only for a stopped intake');
  assert.match(waiting, /data-requirement-save>저장/, 'waiting for answers can still be edited');
  const review = renderIntakePage(project([], { status: 'review' }));
  assert.equal(review.includes('data-requirement-edit'), false, 'not while the spec is under review');
  const old = project([], { status: 'failed', error: '옛 오류', requirementRevisions: [{ text: 'a', at: 1, by: 'local' }, { text: 'b', at: 2, by: 'public' }] });
  assert.match(renderIntakePage(old), /옛 오류/, 'an intake stopped by older code (no failure record) still shows its error');
  assert.match(renderIntakePage(old), /고친 적 2번/);
});

test('notices from a round with a denied read, the title editor, and the lost-source mark in the spec table', () => {
  const html = renderIntakePage(project([q()], { notices: [{ round: 1, at: 1, text: '총괄이 a.md을(를) 읽으려다 거절돼 <b>x</b>' }] }));
  assert.match(html, /<h2>참고<\/h2><ul><li>총괄이 a\.md을\(를\) 읽으려다 거절돼 &lt;b&gt;x&lt;\/b&gt;<\/li>/);
  assert.match(html, /data-title-edit>제목 고치기/);
  const editing = renderIntakePage(project([q()]), { titleDraft: '새 "제목"' });
  assert.match(editing, /<form class="title-edit" data-title-form><input data-title-input maxlength="120" value="새 &quot;제목&quot;"/);
  assert.match(editing, /data-title-cancel>취소/);
  const review = renderIntakePage(project([], { status: 'review', spec: { outcome: '결과', scope_in: '범위' },
    sources: { outcome: { kind: 'quote', quote: '결과', lost: true }, scope_in: { kind: 'quote', quote: '범위' } } }));
  assert.match(review, /<tr class="lost-source"><th scope="row">결과<\/th><td>결과<\/td><td class="hint">출처 사라짐/);
  assert.match(review, /<tr><th scope="row">할 것<\/th><td>범위<\/td><td class="hint">요구사항 인용/);
});

test('a stopped intake shows its reason once: the badge and the retry card do not repeat the sentence', () => {
  const reason = '총괄이 파일을 읽으려다 거절됐고(Read a.md) 쓸 수 있는 회신이 없습니다.';
  const failure = { status: 'refused', reason, hint: '다시 시도하세요', excerpt: '', denials: [], lead: null };
  const failed = project([], { status: 'failed', error: reason, failure });
  const item = { id: 'intake:p1:fail', projectId: 'p1', kind: 'intakefail', title: 'Album', who: '총괄', here: true, detail: `${reason}\n다음 할 일: 다시 시도하세요`,
    options: [{ id: 'retry', label: '다시 시도', text: 'none' }] };
  const html = renderIntakePage(failed, { items: [item] });
  assert.equal(html.split(reason).length - 1, 1, 'the reason appears once on the page');
  assert.match(html, /data-decision-option="retry"/, 'the retry button stays');
  assert.match(html, /다음 할 일:<\/strong> 다시 시도하세요/);
});


test('unsent folder failure guides repair and retry and corrects the old attachment notice', () => {
  const reason='총괄에게 보내지 못했습니다: 관리 작업 폴더와 전달 경로가 일치하지 않습니다.';
  const p=project([], {status:'failed',round:1,error:reason,failure:{status:'not_sent',reason,hint:'연결 확인',denials:[]},
    notices:[{round:1,text:'첨부 1개 중 일부가 잘려 총괄에게 전달됐습니다(자료당 24,000자·전체 60,000자).'}]});
  const html=renderIntakePage(p);
  assert.match(html,/이미 선택한 작업 폴더와 총괄의 폴더가 맞으면 다시 시도/);
  assert.match(html,/data-intake-repair/);assert.doesNotMatch(html,/data-intake-model-settings/);
  assert.match(html,/이번 요청은 총괄에게 보내지지 않았습니다/);assert.doesNotMatch(html,/총괄에게 전달됐습니다/);
});

test('truncation notices are grouped by round without claiming delivery and unrelated notices remain', () => {
  const old='첨부 3개 중 일부가 잘려 총괄에게 전달됐습니다(자료당 24,000자·전체 60,000자).';
  const current='첨부 3개 중 일부가 잘려 이번 요청에 포함됩니다(자료당 24,000자·전체 60,000자). 실제 전달 여부는 요청 결과를 확인하세요.';
  const p=project([], {status:'waiting',round:1,notices:[{round:1,text:old},{round:1,text:current},{round:1,text:'다른 안내 보존'},
    {round:2,text:old},{round:1,text:'첨부 파일명이 잘려 표시됩니다.'}]});
  const html=renderIntakePage(p);
  assert.equal((html.match(/첨부 일부가 길이 제한을 넘었습니다/g)||[]).length,2);
  assert.match(html,/다른 안내 보존/);assert.match(html,/첨부 파일명이 잘려 표시됩니다/);assert.doesNotMatch(html,/총괄에게 전달됐습니다/);
  assert.doesNotMatch(html,/이번 요청은 총괄에게 보내지지 않았습니다/);
  p.intake.status='failed';p.intake.failure={status:'not_sent',reason:'실패'};
  const failed=renderIntakePage(p);
  assert.equal((failed.match(/이번 요청은 총괄에게 보내지지 않았습니다/g)||[]).length,1);
});

test('the 진행 bar says what is left, counts unsaved typed text as an answer, and marks saved vs unsaved on the card', () => {
  const intake = { status: 'waiting', round: 2, questions: [{ id: 'q1', status: 'open', blocking: true, question: '범위?', options: [], draft: null, round: 2 }, { id: 'q2', status: 'open', blocking: false, question: '제약?', options: [], draft: { value: '저장한 답', by: 'typed' }, round: 2 }] };
  assert.equal(sendState(intake).canSend, false);assert.equal(sendState(intake, { q1: '  ' }).canSend, false, 'blank text is not an answer');
  const typed = sendState(intake, { q1: '새로 적은 답' });assert.equal(typed.canSend, true);assert.equal(typed.unsaved, 1);
  const html = renderIntakePage({ id: 'p', name: 'A', intake, status: 'active' }, { items: [], typed: { q1: '새로 적은 답', q2: '고치는 중' } });
  assert.match(html, /intake-send-bar/);assert.match(html, /저장하지 않은 입력 2개는 함께 저장해서 보냅니다/);assert.match(html, /저장하지 않은 입력/);assert.match(html, /<span class="pill saved">저장됨<\/span>/);
  const blocked = renderIntakePage({ id: 'p', name: 'A', intake, status: 'active' }, { items: [], typed: {} });
  assert.match(blocked, /꼭 필요한 질문 1개에 답이 남았습니다: 범위\?/);assert.match(blocked, /data-intake-submit disabled>진행/);
});
