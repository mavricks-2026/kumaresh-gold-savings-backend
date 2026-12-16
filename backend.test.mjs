import assert from 'node:assert/strict';
import { once } from 'node:events';
import { request } from 'node:http';
import { test } from 'node:test';
import { createDemoServer } from './server.mjs';

async function demo(t) {
  const server = createDemoServer(':memory:').listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = 'http://127.0.0.1:' + server.address().port + '/v1';

  async function api(path, { method = 'GET', body, token, key, status = 200 } = {}) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (key) headers['Idempotency-Key'] = key;
    const response = await fetch(base + path, { method, headers, body: body && JSON.stringify(body) });
    const json = await response.json();
    assert.equal(response.status, status, method + ' ' + path + ' returned ' + JSON.stringify(json));
    return json;
  }

  async function signIn(phone) {
    const challenge = await api('/auth/otp-challenges', { method: 'POST', body: { phone } });
    const session = await api('/auth/otp-challenges/' + challenge.challengeId + '/verify',
      { method: 'POST', body: { code: challenge.demoCode } });
    return { phone, token: session.token, challenge };
  }

  return { api, signIn, base };
}

test('Silver pending checkout credits one Silver wallet entry and never credits Gold', async (t) => {
  const { api, signIn } = await demo(t);
  const { token } = await signIn('+919876543210');
  const { token: otherUser } = await signIn('+919876543211');
  assert.deepEqual((await api('/metals/gold/rates')).rates.map((rate) => rate.purity), ['22k']);
  const { schemes } = await api('/metals/silver/savings/schemes');
  const body = { purpose: 'contribution', amountPaise: 10000, schemeId: schemes[0].id };
  await api('/metals/gold/quotes', { method: 'POST', token, body, status: 404 });
  const quote = await api('/metals/silver/quotes', { method: 'POST', token, body });
  await api('/metals/gold/orders', { method: 'POST', token, body: { quoteId: quote.id }, status: 404 });
  const order = await api('/metals/silver/orders', { method: 'POST', token, body: { quoteId: quote.id } });
  const orderPath = '/metals/silver/orders/' + order.id;
  const paymentPath = orderPath + '/payment-attempts';
  await api(orderPath, { token: otherUser, status: 404 });
  const attempt = await api(paymentPath, { method: 'POST', token, key: 'retry', body: { scenario: 'pending' } });
  await api(paymentPath, { method: 'POST', token, key: 'second', body: { scenario: 'pending' }, status: 409 });
  assert.equal((await api(orderPath + '/confirmation', { token })).creditedGrams, null);
  const resolve = '/demo' + paymentPath + '/' + attempt.id + '/resolve';
  const resolutions = await Promise.all([1, 2].map(() =>
    api(resolve, { method: 'POST', token, body: { status: 'succeeded' } })));
  assert.ok(resolutions.every((result) => result.status === 'succeeded'));
  const replay = await api(paymentPath, { method: 'POST', token, key: 'retry', body: { scenario: 'pending' } });
  assert.equal(replay.id, attempt.id);
  assert.equal((await api('/me/metals/silver/wallet', { token })).balances[0].totalGrams, 1);
  assert.equal((await api('/me/metals/gold/wallet', { token })).balances[0].totalGrams, 0);
  const confirmation = await api(orderPath + '/confirmation', { token });
  assert.equal(confirmation.creditedGrams, 1);
  const detail = await api('/me/metals/silver/transactions/' + confirmation.reference, { token });
  assert.equal(detail.kind, 'savings_contribution');
  assert.equal((await api('/me/metals/silver/transactions', { token })).entries.length, 1);
  assert.equal((await api('/me/metals/silver/savings/plans/' + confirmation.planId, { token })).status, 'awaiting_authorization');
});

test('22K payment and pickup keep available Gold, inventory, and activity consistent', async (t) => {
  const { api, signIn } = await demo(t);
  const { token } = await signIn('+919876543210');
  const orderCall = { method: 'POST', token };
  const quote = await api('/metals/gold/quotes', {
    ...orderCall, body: { purpose: 'purchase', purity: '22k', amountPaise: 1438000 },
  });
  const order = await api('/metals/gold/orders', { ...orderCall, body: { quoteId: quote.id } });
  const attempts = '/metals/gold/orders/' + order.id + '/payment-attempts';
  await api(attempts, { ...orderCall, key: 'failed', body: { scenario: 'failed' } });
  assert.equal((await api('/me/metals/gold/wallet', { token })).balances[0].totalGrams, 0);
  await api(attempts, { ...orderCall, key: 'paid', body: { scenario: 'succeeded' } });
  const { items } = await api('/shops/kumaresh/gold/pickup-items', { token });
  const pickup = await api('/gold/pickup-quotes', { ...orderCall, body: { shopId: 'kumaresh', itemId: items[0].id } });
  const competingQuote = await api('/gold/pickup-quotes', { ...orderCall, body: { shopId: 'kumaresh', itemId: items[0].id } });
  assert.equal(pickup.reservedGrams, 2);
  assert.equal(pickup.dueGrams, 1);
  const request = await api('/gold/pickup-requests', { ...orderCall, body: { quoteId: pickup.id } });
  await api('/gold/pickup-requests', { ...orderCall, body: { quoteId: competingQuote.id }, status: 409 });
  const replay = await api('/gold/pickup-requests', { ...orderCall, body: { quoteId: pickup.id } });
  assert.deepEqual(replay, request);
  const wallet = await api('/me/metals/gold/wallet', { token });
  assert.equal(wallet.balances[0].totalGrams, 2);
  assert.equal(wallet.balances[0].availableGrams, 0);
  assert.equal((await api('/me/activity', { token })).entries.length, 2);
  assert.equal((await api('/shops/kumaresh/gold/pickup-items', { token })).items.length, 0);
  await api('/metals/silver/pickup-requests', { ...orderCall, status: 404 });
  await api('/gold/sell', { ...orderCall, status: 404 });
});

test('OTP is single-use and onboarding and MPIN sign-in persist the demo account', async (t) => {
  const { api, signIn } = await demo(t);
  const { token, phone, challenge } = await signIn('+919876543210');
  await api('/auth/otp-challenges/' + challenge.challengeId + '/verify',
    { method: 'POST', body: { code: challenge.demoCode }, status: 401 });
  await api('/me/mpin', { method: 'PUT', token, body: { mpin: '2580' } });
  const signInResult = await api('/auth/mpin/sign-in', { method: 'POST', body: { phone, mpin: '2580' } });
  await api('/me/mpin', { method: 'PUT', token: signInResult.token, body: { mpin: '3333' }, status: 403 });
  await api('/me/onboarding/profile/confirm', { method: 'POST', token });
  await api('/me/kyc/defer', { method: 'POST', token });
  await api('/me/kyc/submissions', { method: 'POST', token, body: { documentType: 'pan', useSample: true } });
  await api('/me/onboarding/bank/skip', { method: 'POST', token });
  assert.deepEqual(await api('/me/onboarding', { token: signInResult.token }),
    { profileReviewed: true, kycStatus: 'sample_verified', bankStatus: 'skipped' });
});

test('sign-out revokes only the current bearer session', async (t) => {
  const { api, signIn } = await demo(t);
  const { token, phone } = await signIn('+919876543210');
  await api('/me/mpin', { method: 'PUT', token, body: { mpin: '2580' } });
  const otherSession = await api('/auth/mpin/sign-in', { method: 'POST', body: { phone, mpin: '2580' } });

  await api('/me/session', { method: 'DELETE', status: 401 });
  assert.deepEqual(await api('/me/session', { method: 'DELETE', token }), { signedOut: true });
  await api('/me/profile', { token, status: 401 });
  await api('/me/session', { method: 'DELETE', token, status: 401 });
  await api('/me/profile', { token: otherSession.token });
});

test('OTP resend preserves the phone attempt limit and replaces only the current challenge', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { api } = await demo(t);
  const phone = '+919876543210';
  const start = '/auth/otp-challenges';
  const challenge = await api(start, { method: 'POST', body: { phone } });
  const path = start + '/' + challenge.challengeId;
  for (let attempt = 0; attempt < 5; attempt++) {
    await api(path + '/verify', { method: 'POST', body: { code: '0000' }, status: 401 });
  }
  now += 31_000;
  const replacement = await api(path + '/resend', { method: 'POST' });
  const replacementPath = start + '/' + replacement.challengeId;
  await api(path + '/resend', { method: 'POST', status: 404 });
  await api(path + '/verify', { method: 'POST', body: { code: challenge.demoCode }, status: 401 });
  await api(replacementPath + '/verify', { method: 'POST', body: { code: replacement.demoCode }, status: 401 });
  now += 270_000;
  await api(replacementPath + '/verify', { method: 'POST', body: { code: replacement.demoCode } });
  await api(replacementPath + '/resend', { method: 'POST', status: 404 });
});

test('MPIN recovery proof stays scoped through resend and is replaced after one reset', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { api, signIn } = await demo(t);
  const { token, phone } = await signIn('+919876543210');
  const setPin = (session, mpin, status = 200) =>
    api('/me/mpin', { method: 'PUT', token: session, body: { mpin }, status });
  await setPin(token, '2580');
  await setPin(token, '1234', 403);
  now += 31_000;
  const normalSession = await signIn(phone);
  await setPin(normalSession.token, '1234', 403);
  now += 31_000;
  const start = await api('/auth/mpin/recovery', { method: 'POST', body: { phone } });
  now += 31_000;
  const recovery = await api('/auth/otp-challenges/' + start.challengeId + '/resend', { method: 'POST' });
  const proof = await api('/auth/otp-challenges/' + recovery.challengeId + '/verify',
    { method: 'POST', body: { code: recovery.demoCode } });
  await api('/me/profile', { token: proof.token, status: 403 });
  await api('/me/onboarding/profile/confirm', { method: 'POST', token: proof.token, status: 403 });
  await api('/me/profile', { token });

  now += 31_000;
  const pending = await api('/auth/otp-challenges', { method: 'POST', body: { phone } });
  const replacement = await setPin(proof.token, '1234');
  assert.equal(replacement.configured, true);
  assert.notEqual(replacement.token, proof.token);
  await api('/me/profile', { token: replacement.token });
  await setPin(proof.token, '9876', 401);
  await setPin(replacement.token, '9876', 403);
  await api('/me/profile', { token, status: 401 });
  await api('/me/profile', { token: normalSession.token, status: 401 });
  await api('/auth/otp-challenges/' + pending.challengeId + '/verify',
    { method: 'POST', body: { code: pending.demoCode }, status: 401 });
  await api('/auth/mpin/sign-in', { method: 'POST', body: { phone, mpin: '2580' }, status: 401 });
  await api('/auth/mpin/sign-in', { method: 'POST', body: { phone, mpin: '1234' } });
});

test('MPIN recovery cannot create an account and expires before it can reset a PIN', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { api, signIn } = await demo(t);
  const phone = '+919876543210';
  async function recoveryProof(status = 200) {
    const challenge = await api('/auth/mpin/recovery', { method: 'POST', body: { phone } });
    return api('/auth/otp-challenges/' + challenge.challengeId + '/verify',
      { method: 'POST', body: { code: challenge.demoCode }, status });
  }
  await recoveryProof(401);
  now += 31_000;
  const { token } = await signIn(phone);
  await api('/me/mpin', { method: 'PUT', token, body: { mpin: '2580' } });
  now += 31_000;
  const proof = await recoveryProof();
  now += 10 * 60_000;
  await api('/me/mpin', { method: 'PUT', token: proof.token, body: { mpin: '1234' }, status: 401 });
  await api('/auth/mpin/sign-in', { method: 'POST', body: { phone, mpin: '2580' } });
});

test('MPIN sign-in caps verification work across different phone numbers', async (t) => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const { api, signIn } = await demo(t);
  const { token, phone } = await signIn('+919876543210');
  await api('/me/mpin', { method: 'PUT', token, body: { mpin: '2580' } });
  for (let attempt = 0; attempt < 30; attempt++) {
    await api('/auth/mpin/sign-in', {
      method: 'POST', body: { phone: '+91970000' + String(attempt).padStart(4, '0'), mpin: '2580' }, status: 401,
    });
  }
  const body = { phone, mpin: '2580' };
  await api('/auth/mpin/sign-in', { method: 'POST', body, status: 429 });
  now += 60_000;
  await api('/auth/mpin/sign-in', { method: 'POST', body });
});

test('a session revoked while a request body is still arriving cannot change onboarding', async (t) => {
  const { api, signIn, base } = await demo(t);
  const { token, phone } = await signIn('+919876543210');
  await api('/me/mpin', { method: 'PUT', token, body: { mpin: '2580' } });
  const otherSession = await api('/auth/mpin/sign-in', { method: 'POST', body: { phone, mpin: '2580' } });
  const payload = JSON.stringify({ documentType: 'pan', useSample: true });
  const req = request(base + '/me/kyc/submissions', {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + token, Expect: '100-continue',
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload),
    },
  });
  req.setTimeout(5000, () => req.destroy(new Error('Timed out waiting for the KYC response')));
  const continued = once(req, 'continue');
  const received = once(req, 'response');
  received.catch(() => {});
  req.flushHeaders();
  try {
    await continued;
    await api('/me/session', { method: 'DELETE', token });
    req.end(payload);
    const [response] = await received;
    response.resume();
    assert.equal(response.statusCode, 401);
    const kyc = await api('/me/kyc', { token: otherSession.token });
    assert.equal(kyc.status, 'not_started');
  } finally {
    req.destroy();
  }
});
