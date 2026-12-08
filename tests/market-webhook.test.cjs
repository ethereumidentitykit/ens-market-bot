require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const { verifyMarketWebhook } = require('../src/middleware/marketWebhook');

test('Grails verifies the exact UTF-8 bytes with the secret for that route', () => {
  const body = Buffer.from('{"name":"café"}');
  const headers = { 'x-grails-delivery-id': 'registration/block/tx', 'x-qn-nonce': 'n', 'x-qn-timestamp': '123' };
  const secret = 'fixture';
  headers['x-qn-signature'] = createHmac('sha256', secret).update('n123').update(body).digest('hex');
  const req = { get: key => headers[key] };
  const res = { status(code) { this.code = code; return this; }, json() {} };
  assert.equal(verifyMarketWebhook(req, res, body, secret), true);
  assert.equal(verifyMarketWebhook(req, res, Buffer.concat([body, Buffer.from('\n')]), secret), false);
  assert.equal(res.code, 401);
  assert.equal(verifyMarketWebhook(req, res, body, 'other-route'), false);
  assert.equal(verifyMarketWebhook(req, res, body, ''), false);
  assert.equal(res.code, 503);
  delete headers['x-grails-delivery-id'];
  assert.equal(verifyMarketWebhook(req, res, body, ''), false);
  assert.equal(res.code, 503);
  for (const bad of [undefined, 'abc', 'g'.repeat(64)]) {
    headers['x-qn-signature'] = bad;
    assert.equal(verifyMarketWebhook(req, res, body, secret), false);
    assert.equal(res.code, 401);
  }
});
