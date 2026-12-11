import { test } from 'node:test';
import assert from 'node:assert/strict';
import { errorExcerpt, errorFacts } from '../src/diagnostics.ts';
import { DeliveryError } from '../src/delivery-error.ts';
test('diagnostics preserve safe classification without message or credentials', () => {
  const e = Object.assign(new Error('secret prompt'), { code: 'ECONNRESET', config: { headers: { Authorization: 'secret' } } });
  assert.equal(errorFacts(e).errorCode, 'ECONNRESET');
  assert.doesNotMatch(JSON.stringify(errorFacts(e)), /secret|prompt|headers|Authorization/);
});
test('diagnostics retain sanitized delivery category and numeric API code', () => {
  const facts = errorFacts(new DeliveryError('api', true, 230020));
  assert.equal(facts.deliveryCategory, 'api');
  assert.equal(facts.apiCode, 230020);
  assert.equal(facts.retryable, true);
  assert.doesNotMatch(JSON.stringify(errorFacts(new DeliveryError('secret prompt', false))), /secret|prompt/);
});
test('unknown errors carry a redacted bounded single-line excerpt', () => {
  const e = Object.assign(new Error(`boom at https://open.feishu.cn/api?app_secret=abc&x=1\n second line ${'t'.repeat(40)}`), { name: 'LarkError' });
  const facts = errorFacts(e);
  assert.equal(facts.errorKind, 'UnknownError');
  assert.match(facts.errorMessage!, /^boom at https:\/\/open\.feishu\.cn\/api\?… second line …$/);
});
test('excerpts are masked only at 32+ characters and truncated to 300', () => {
  assert.equal(errorExcerpt(new Error('a'.repeat(31))), 'a'.repeat(31));
  assert.equal(errorExcerpt(new Error('a'.repeat(32))), '…');
  const long = errorExcerpt(new Error('word '.repeat(80)));
  assert.equal(long!.length, 301); assert.ok(long!.endsWith('…'));
});
test('known errors and non-error throwables carry no excerpt', () => {
  assert.equal(errorFacts(new Error('secret prompt')).errorMessage, undefined);
  assert.equal(errorFacts(Object.assign(new Error('x'), { name: 'TypeError' })).errorMessage, undefined);
  assert.equal(errorExcerpt(undefined), undefined);
  assert.equal(errorExcerpt({ code: 'WEIRD' }), undefined);
  assert.equal(errorExcerpt('thrown text'), 'thrown text');
  assert.doesNotMatch(JSON.stringify(errorFacts(new Error('secret prompt'))), /secret/);
});
