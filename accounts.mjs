import { createHash, createHmac, randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { assert, choice, id, minute, text } from './store.mjs';

const phoneNumber = (value) => text(value, 'phone', /^\+[1-9]\d{7,14}$/);
const pin = (value) => text(value, 'MPIN', /^\d{4}$/);
const hashToken = (value) => createHash('sha256').update(value).digest('hex');
const pinHash = (value, salt) => scryptSync(value, salt, 32).toString('hex');
const same = (first, second) => timingSafeEqual(Buffer.from(first, 'hex'), Buffer.from(second, 'hex'));

export function accountRoutes(route, store) {
  const { get, run, atomic } = store;
  const otpSecret = randomBytes(32);
  let mpinWindowEndsAt = 0;
  let mpinChecks = 0;
  const otpHash = (challenge, code) => createHmac('sha256', otpSecret)
    .update(challenge).update(code).digest('hex');

  function newSession(user, verifiedAt = 0, recovery = false) {
    const token = randomBytes(32).toString('base64url');
    const expiresAt = Date.now() + (recovery ? 10 : 12 * 60) * minute;
    const tokenHash = hashToken(token);
    run('INSERT INTO sessions VALUES (?, ?, ?, ?)', tokenHash, user.id, expiresAt, verifiedAt);
    if (recovery) run('INSERT INTO mpin_recovery_sessions VALUES (?)', tokenHash);
    return { token, expiresAt, mpinConfigured: Boolean(user.mpin), onboarding: onboarding(user) };
  }

  function onboarding(user) {
    return {
      profileReviewed: Boolean(user.profile_reviewed),
      kycStatus: user.kyc_status,
      bankStatus: user.bank_status,
    };
  }

  function issue(phone, resendId, recovery = false) {
    return atomic(() => {
      if (resendId) {
        const challenge = get('SELECT c.phone, r.challenge_id IS NOT NULL AS recovery FROM otp_challenges c ' +
          'LEFT JOIN mpin_recovery_challenges r ON r.challenge_id = c.id WHERE c.id = ? AND c.used = 0', resendId);
        assert(challenge, 404, 'Challenge not found');
        phone = challenge.phone;
        recovery = Boolean(challenge.recovery);
      }
      const now = Date.now();
      const recent = get('SELECT id FROM otp_challenges WHERE phone = ? AND expires_at > ?', phone, now + 270_000);
      assert(!recent, 429, 'Wait 30 seconds before requesting another code');
      const challengeId = id();
      const demoCode = String(randomInt(1000, 10_000));
      const expiresAt = now + 5 * minute;
      run('UPDATE otp_challenges SET used = 1 WHERE phone = ? AND used = 0', phone);
      run('INSERT INTO otp_challenges (id, phone, verifier, expires_at) VALUES (?, ?, ?, ?)',
        challengeId, phone, otpHash(challengeId, demoCode), expiresAt);
      if (recovery) run('INSERT INTO mpin_recovery_challenges VALUES (?)', challengeId);
      return { challengeId, demoCode, expiresAt };
    });
  }

  route('POST', '/auth/otp-challenges', ({ body }) => issue(phoneNumber(body.phone)), { public: true });
  route('POST', '/auth/otp-challenges/:id/resend', ({ params }) => issue(undefined, params.id), { public: true });
  route('POST', '/auth/mpin/recovery', ({ body }) => issue(phoneNumber(body.phone), undefined, true), { public: true });

  route('POST', '/auth/otp-challenges/:id/verify', ({ params, body }) => {
    const code = text(body.code, 'code', /^\d{4}$/);
    const session = atomic(() => {
      const now = Date.now();
      const record = get('SELECT c.*, r.challenge_id IS NOT NULL AS recovery FROM otp_challenges c ' +
        'LEFT JOIN mpin_recovery_challenges r ON r.challenge_id = c.id WHERE c.id = ?', params.id);
      assert(record && !record.used && record.expires_at > now, 401, 'Invalid or expired code');
      const { attempts } = get('SELECT COALESCE(SUM(attempts), 0) AS attempts FROM otp_challenges ' +
        'WHERE phone = ? AND expires_at > ?', record.phone, now);
      assert(attempts < 5, 401, 'Invalid or expired code');
      if (!same(record.verifier, otpHash(params.id, code))) {
        run('UPDATE otp_challenges SET attempts = attempts + 1 WHERE id = ?', params.id);
        return null;
      }
      run('UPDATE otp_challenges SET used = 1 WHERE id = ?', params.id);
      if (!record.recovery) run('INSERT OR IGNORE INTO users (id, phone) VALUES (?, ?)', id(), record.phone);
      const user = get('SELECT * FROM users WHERE phone = ?', record.phone);
      if (!user) return null;
      return newSession(user, now, Boolean(record.recovery));
    });
    assert(session, 401, 'Invalid or expired code');
    return session;
  }, { public: true });

  route('PUT', '/me/mpin', ({ user, body }) => {
    const value = pin(body.mpin);
    const salt = randomBytes(16).toString('hex');
    return atomic(() => {
      const now = Date.now();
      const session = sessionUser(user.token_hash, now);
      assert(session, 401, 'A valid session is required');
      assert(session.otp_verified > now - 10 * minute, 403, 'Verify your phone before setting an MPIN');
      assert(!session.mpin || session.recovery, 403, 'Use MPIN recovery to reset your MPIN');
      run('UPDATE users SET mpin = ? WHERE id = ?', salt + ':' + pinHash(value, salt), user.id);
      run('DELETE FROM mpin_attempts WHERE phone = ?', user.phone);
      run('UPDATE otp_challenges SET used = 1 WHERE phone = ? AND used = 0', user.phone);
      if (session.recovery) {
        run('DELETE FROM sessions WHERE user_id = ?', user.id);
        const replacement = newSession({ ...user, mpin: true });
        return { configured: true, token: replacement.token, expiresAt: replacement.expiresAt };
      }
      run('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?', user.id, user.token_hash);
      run('UPDATE sessions SET otp_verified = 0 WHERE token_hash = ?', user.token_hash);
      return { configured: true };
    });
  }, { allowRecovery: true });

  route('POST', '/auth/mpin/sign-in', ({ body }) => {
    const phone = phoneNumber(body.phone);
    const value = pin(body.mpin);
    const session = atomic(() => {
      const now = Date.now();
      const previous = get('SELECT * FROM mpin_attempts WHERE phone = ?', phone);
      const active = previous && previous.reset_at > now;
      assert(!active || previous.attempts < 5, 429, 'Too many attempts');
      if (now >= mpinWindowEndsAt) {
        mpinWindowEndsAt = now + minute;
        mpinChecks = 0;
      }
      assert(mpinChecks < 30, 429, 'Too many attempts');
      mpinChecks++;
      const user = get('SELECT * FROM users WHERE phone = ?', phone);
      const [salt, verifier] = user?.mpin?.split(':') ?? ['unconfigured', '0'.repeat(64)];
      const matches = same(verifier, pinHash(value, salt));
      if (user?.mpin && matches) {
        run('DELETE FROM mpin_attempts WHERE phone = ?', phone);
        return newSession(user);
      }
      run('INSERT OR REPLACE INTO mpin_attempts VALUES (?, ?, ?)',
        phone, active ? previous.attempts + 1 : 1, active ? previous.reset_at : now + 15 * minute);
      return null;
    });
    assert(session, 401, 'Invalid mobile number or MPIN');
    return session;
  }, { public: true });

  route('DELETE', '/me/session', ({ user }) => {
    run('DELETE FROM sessions WHERE token_hash = ? AND user_id = ?', user.token_hash, user.id);
    return { signedOut: true };
  }, { allowRecovery: true });

  route('GET', '/me/profile', ({ user }) => ({
    id: user.id, name: 'Demo customer', phone: user.phone.slice(0, -4).replace(/\d/g, '•') + user.phone.slice(-4),
    email: null, city: null, avatar: null,
  }));
  route('GET', '/me/onboarding', ({ user }) => onboarding(user));
  route('POST', '/me/onboarding/profile/confirm', ({ user }) => {
    run('UPDATE users SET profile_reviewed = 1 WHERE id = ?', user.id);
    return { profileReviewed: true };
  });

  route('GET', '/me/kyc', ({ user }) => ({ status: user.kyc_status, documentType: user.kyc_type }));
  route('POST', '/me/kyc/submissions', ({ user, body }) => {
    const documentType = choice(body.documentType, 'documentType', ['pan', 'aadhaar']);
    assert(body.useSample === true, 400, 'Only the sample document is supported');
    run("UPDATE users SET kyc_status = 'sample_verified', kyc_type = ? WHERE id = ?", documentType, user.id);
    return { status: 'sample_verified', documentType };
  });
  route('POST', '/me/kyc/defer', ({ user }) => {
    run("UPDATE users SET kyc_status = 'deferred' WHERE id = ? AND kyc_status = 'not_started'", user.id);
    return { status: get('SELECT kyc_status FROM users WHERE id = ?', user.id).kyc_status };
  });

  function bankSummary(status) {
    const account = status === 'sample_linked'
      ? { accountHolder: 'Demo customer', bankName: 'Sample Bank', accountNumber: '•••• 4821' }
      : null;
    return { status, account };
  }

  route('GET', '/me/bank-account', ({ user }) => bankSummary(user.bank_status));
  route('PUT', '/me/bank-account', ({ user, body }) => {
    assert(body.useSample === true, 400, 'Only the sample bank account is supported');
    run("UPDATE users SET bank_status = 'sample_linked' WHERE id = ?", user.id);
    return bankSummary('sample_linked');
  });
  route('POST', '/me/onboarding/bank/skip', ({ user }) => {
    run("UPDATE users SET bank_status = 'skipped' WHERE id = ? AND bank_status = 'not_started'", user.id);
    return bankSummary(get('SELECT bank_status FROM users WHERE id = ?', user.id).bank_status);
  });

  function sessionUser(tokenHash, now) {
    return get('SELECT users.*, sessions.otp_verified, sessions.token_hash, r.token_hash IS NOT NULL AS recovery ' +
      'FROM users JOIN sessions ON sessions.user_id = users.id ' +
      'LEFT JOIN mpin_recovery_sessions r ON r.token_hash = sessions.token_hash ' +
      'WHERE sessions.token_hash = ? AND sessions.expires_at > ?', tokenHash, now);
  }

  return (header, allowRecovery) => {
    const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(header ?? '');
    assert(match, 401, 'A valid session is required');
    const user = sessionUser(hashToken(match[1]), Date.now());
    assert(user, 401, 'A valid session is required');
    assert(!user.recovery || allowRecovery, 403, 'This session is limited to MPIN recovery');
    return user;
  };
}
