'use strict';
const crypto = require('node:crypto');
const {
  fail, getEnv, getClient, assertSecrets, json, parseBody, assertPost, assertOrigin,
  clientIp, rateLimit, hashPassword, codeHash, createSession, getSessionUser,
  invalidateUserSessions, audit, sendError, textField
} = require('../lib/security');
const { shouldRunPeriodic } = require('../lib/scale-engine');

function strongPassword(value) {
  if (typeof value !== 'string' || value.length < 14 || value.length > 128 || /\s/.test(value)) return false;
  let groups = 0;
  if (/[a-z]/.test(value)) groups++;
  if (/[A-Z]/.test(value)) groups++;
  if (/[0-9]/.test(value)) groups++;
  if (/[^A-Za-z0-9]/.test(value)) groups++;
  if (groups < 4) return false;
  return !['passwordpassword', 'qwertyuiop123!', '1234567890123!', 'letmein123456!!'].includes(value.toLowerCase());
}

function validEmail(value) {
  const email = textField(value, 'Email', 5, 254).toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
  return email;
}

function ensureMailConfigured() {
  if (!getEnv('BREVO_API_KEY') || !getEnv('BREVO_SENDER_EMAIL')) {
    fail(503, 'Email OTP is not configured yet. Add BREVO_API_KEY and BREVO_SENDER_EMAIL with a verified sender.');
  }
}

async function sendOtp(email, name, code, kind) {
  const apiKey = getEnv('BREVO_API_KEY');
  const senderEmail = getEnv('BREVO_SENDER_EMAIL');
  const senderName = getEnv('BREVO_SENDER_NAME') || 'ArixSchool';
  const safeName = String(name || 'there').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const isReset = kind === 'principal_password_reset';
  const subject = isReset ? 'Reset your ArixSchool principal password' : 'Your ArixSchool sign-in code';
  let response;
  try {
    response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { accept: 'application/json', 'api-key': apiKey, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email, name: name || email }],
        subject,
        textContent: `Hello ${name || ''}, your ArixSchool ${isReset ? 'password-reset' : 'sign-in'} code is ${code}. It expires in 10 minutes and can be used once. If you did not request it, ignore this email.`,
        htmlContent: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:30px;color:#182338"><p style="font-size:12px;letter-spacing:2px;color:#52627a;font-weight:700">ARIXSCHOOL</p><h1 style="font-size:23px">${isReset ? 'Reset your password' : 'Sign in securely'}</h1><p>Hello ${safeName}, use the one-time code below to ${isReset ? 'reset your principal password' : 'sign in to ArixSchool'}.</p><div style="font-size:34px;letter-spacing:10px;font-weight:800;padding:18px 22px;background:#f2f5fa;border-radius:12px;display:inline-block">${code}</div><p style="color:#65738a">This code expires in 10 minutes, can be used once, and should never be shared.</p></div>`
      })
    });
  } catch {
    throw new Error('mail_provider_unavailable');
  }
  if (!response.ok) {
    try { console.error('[ArixSchool access email] Brevo HTTP', response.status); } catch {}
    throw new Error('mail_provider_rejected');
  }
}

async function requestCode(db, body, ip, purpose) {
  ensureMailConfigured();
  const email = validEmail(body.email);
  await rateLimit(`access:request:${purpose}:ip:${ip}`, 60, 900, { tier: 'auth-critical' });
  await rateLimit(`access:request:${purpose}:email:${email}`, 3, 3600, { tier: 'auth-critical' });
  const generic = 'If this email belongs to an eligible ArixSchool account, a one-time code may arrive shortly. Check your inbox and spam folder, or contact your school administrator if nothing arrives.';

  // Throttled sweep keeps table bounded without write-lock storms under burst load
  if (shouldRunPeriodic('access_challenges_sweep', 5 * 60 * 1000)) {
    Promise.resolve(
      db.from('school_access_challenges').delete().lt('expires_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString())
    ).catch(() => {});
  }

  const challengeId = crypto.randomUUID();
  const allowedRoles = purpose === 'principal_password_reset'
    ? ['principal']
    : ['principal', 'teacher', 'parent', 'librarian', 'accountant', 'transport_manager', 'hr_manager', 'admissions_officer', 'staff'];
  const { data: candidates, error } = await db
    .from('school_users')
    .select('id,school_id,role,email,full_name,active')
    .eq('active', true)
    .eq('email', email)
    .in('role', allowedRoles)
    .limit(2);
  if (error) throw new Error('account email lookup failed');

  // Email may exist in multiple schools. Do not guess which account to sign into.
  if (!candidates || candidates.length !== 1) return { ok: true, challengeId, message: generic };
  const user = candidates[0];
  if (purpose === 'email_login' && user.role === 'student') return { ok: true, challengeId, message: generic };
  const code = String(crypto.randomInt(0, 10000)).padStart(4, '0');
  const oldDelete = await db.from('school_access_challenges').delete().eq('user_id', user.id).eq('purpose', purpose).is('consumed_at', null);
  if (oldDelete.error) throw new Error('prior OTP cleanup failed');
  const { error: insertError } = await db.from('school_access_challenges').insert({
    id: challengeId,
    user_id: user.id,
    email: user.email.toLowerCase(),
    purpose,
    code_hash: codeHash(challengeId, code),
    expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
  });
  if (insertError) throw new Error('OTP challenge creation failed');
  try {
    await sendOtp(user.email, user.full_name, code, purpose);
  } catch {
    await db.from('school_access_challenges').delete().eq('id', challengeId).catch(() => {});
    console.error('[ArixSchool access email] delivery failed');
    return { ok: true, challengeId, message: generic };
  }
  return { ok: true, challengeId, message: generic };
}

async function completeReset(db, body, ip) {
  await rateLimit(`access:reset:complete:ip:${ip}`, 80, 900, { tier: 'auth-critical' });
  const challengeId = textField(body.challengeId, 'Verification session', 36, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(challengeId)) {
    fail(400, 'Verification session is invalid. Request a new code.');
  }
  const code = String(body.code || '').trim();
  if (!/^\d{4}$/.test(code)) fail(400, 'Enter the four-digit code from the email.');
  if (!strongPassword(body.newPassword)) {
    fail(400, 'Use 14–128 characters with uppercase, lowercase, a number and a symbol; avoid spaces.');
  }
  await rateLimit(`access:reset:challenge:${challengeId}`, 6, 900, { tier: 'auth-critical' });
  const challenge = await db
    .from('school_access_challenges')
    .select('id,user_id,email,expires_at,attempts,consumed_at,purpose')
    .eq('id', challengeId)
    .maybeSingle();
  if (challenge.error) throw new Error('password reset challenge lookup failed');
  if (
    !challenge.data ||
    challenge.data.purpose !== 'principal_password_reset' ||
    challenge.data.consumed_at ||
    new Date(challenge.data.expires_at).getTime() <= Date.now() ||
    challenge.data.attempts >= 5
  ) {
    fail(400, 'The code is invalid or expired. Request a new code.');
  }
  const h = await hashPassword(body.newPassword);
  const { data, error } = await db.rpc('complete_principal_password_reset', {
    p_challenge_id: challengeId,
    p_code_hash: codeHash(challengeId, code),
    p_password_salt: h.password_salt,
    p_password_hash: h.password_hash
  });
  if (error) throw new Error('principal password reset RPC failed');
  if (!data?.ok) {
    if (data?.error === 'too_many_attempts') fail(429, 'Too many incorrect codes. Request another code.');
    if (data?.error === 'invalid_code') fail(400, 'That code is incorrect. Check your email and try again.');
    fail(400, 'The code is invalid or expired. Request a new code.');
  }
  await invalidateUserSessions(challenge.data.user_id);
  return { ok: true, message: 'Password reset successfully. All existing sessions were signed out; sign in with the new password.' };
}

async function completeEmailLogin(req, res, db, body, ip) {
  await rateLimit(`access:email-login:complete:ip:${ip}`, 80, 900, { tier: 'auth-critical' });
  const challengeId = textField(body.challengeId, 'Verification session', 36, 36);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(challengeId)) {
    fail(400, 'Verification session is invalid. Request a new code.');
  }
  const code = String(body.code || '').trim();
  if (!/^\d{4}$/.test(code)) fail(400, 'Enter the four-digit code from the email.');
  await rateLimit(`access:email-login:challenge:${challengeId}`, 6, 900, { tier: 'auth-critical' });
  const { data, error } = await db.rpc('consume_school_email_login_code', {
    p_challenge_id: challengeId,
    p_code_hash: codeHash(challengeId, code)
  });
  if (error) throw new Error('email login consume RPC failed');
  if (!data?.ok || !data.user_id) {
    if (data?.error === 'too_many_attempts') fail(429, 'Too many incorrect codes. Request another code.');
    fail(400, 'The code is invalid or expired. Request a new code.');
  }
  const { data: user, error: userError } = await db
    .from('school_users')
    .select('id,school_id,role,login_id,email,full_name,active')
    .eq('id', data.user_id)
    .maybeSingle();
  if (userError) throw new Error('email login account lookup failed');
  if (!user || !user.active || user.role === 'student') fail(400, 'The code is invalid or expired. Request a new code.');
  await createSession(req, res, db, user.id);
  await audit(db, user, 'email_otp_login', 'session', null, { role: user.role });
  const routes = {
    principal: '/principal.html',
    teacher: '/teacher.html',
    parent: '/parent.html',
    librarian: '/librarian.html',
    accountant: '/fees.html',
    transport_manager: '/transport.html',
    hr_manager: '/staff.html',
    admissions_officer: '/admissions.html',
    staff: '/operations.html'
  };
  return { ok: true, message: 'Signed in successfully.', redirect: routes[user.role] || '/enterprise.html' };
}

async function handle(req, res) {
  assertPost(req);
  assertOrigin(req);
  assertSecrets();
  const body = await parseBody(req);
  const action = textField(body.action, 'Action', 1, 40);
  const db = getClient();
  const ip = clientIp(req);
  if (action === 'request_principal_reset') return json(res, 200, await requestCode(db, body, ip, 'principal_password_reset'));
  if (action === 'complete_principal_reset') return json(res, 200, await completeReset(db, body, ip));
  if (action === 'request_email_login') return json(res, 200, await requestCode(db, body, ip, 'email_login'));
  if (action === 'complete_email_login') return json(res, 200, await completeEmailLogin(req, res, db, body, ip));
  if (action === 'session') {
    await rateLimit(`access:session:ip:${ip}`, 1800, 60);
    const user = await getSessionUser(req, db);
    if (!user) fail(401, 'Please sign in to continue.');
    return json(res, 200, {
      ok: true,
      user: { id: user.id, schoolId: user.school_id, role: user.role, loginId: user.login_id, email: user.email, fullName: user.full_name }
    });
  }
  fail(400, 'Unknown account access action.');
}

module.exports = async function accessHandler(req, res) {
  try {
    return await handle(req, res);
  } catch (error) {
    return sendError(res, error);
  }
};
module.exports.handle = handle;
