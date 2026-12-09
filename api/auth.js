'use strict';
const crypto = require('node:crypto');
const {
  fail, getEnv, getClient, assertSecrets, json, parseBody, assertPost, assertOrigin,
  clientIp, rateLimit, hashPassword, verifyPassword, randomId, codeHash,
  createSession, destroySession, destroyAllUserSessions, getSessionUser, getCachedSchool,
  audit, sendError, textField
} = require('../lib/security');
const { shouldRunPeriodic } = require('../lib/scale-engine');

function strongPassword(value) {
  if (typeof value !== 'string' || value.length < 14 || value.length > 128) return false;
  if (/\s/.test(value)) return false;
  let classes = 0;
  if (/[a-z]/.test(value)) classes++;
  if (/[A-Z]/.test(value)) classes++;
  if (/[0-9]/.test(value)) classes++;
  if (/[^A-Za-z0-9]/.test(value)) classes++;
  if (classes < 4) return false;
  const lower = value.toLowerCase();
  return !['passwordpassword', 'qwertyuiop123!', '1234567890123!', 'letmein123456!!'].includes(lower);
}

async function sendVerificationEmail(email, fullName, code) {
  const apiKey = getEnv('BREVO_API_KEY');
  const senderEmail = getEnv('BREVO_SENDER_EMAIL');
  const senderName = getEnv('BREVO_SENDER_NAME') || 'ArixSchool';
  if (!apiKey || !senderEmail) {
    fail(503, 'Email verification is not configured. Add the Brevo API key and verified sender email.', 'CONFIG');
  }
  const safeName = String(fullName).replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  let response;
  try {
    response = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'accept': 'application/json', 'api-key': apiKey, 'content-type': 'application/json' },
      signal: AbortSignal.timeout(8000),
      body: JSON.stringify({
        sender: { name: senderName, email: senderEmail },
        to: [{ email, name: fullName }],
        subject: 'Your ArixSchool verification code',
        textContent: `Hello ${fullName}, your ArixSchool verification code is ${code}. It expires in 10 minutes. If you did not request this, ignore this email.`,
        htmlContent: `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:32px;color:#182338"><div style="font-size:13px;letter-spacing:2px;color:#52627a;font-weight:700">ARIXSCHOOL</div><h1 style="font-size:24px">Verify your email</h1><p>Hello ${safeName}, use this one-time code to create your school account.</p><div style="font-size:34px;letter-spacing:10px;font-weight:800;padding:18px 22px;background:#f2f5fa;border-radius:12px;display:inline-block">${code}</div><p style="color:#65738a">This code expires in 10 minutes and can be used once. ArixSchool will never ask you to share it.</p></div>`
      })
    });
  } catch {
    fail(502, 'The verification email service could not be reached. Please try again.', 'EMAIL_FAILED');
  }
  if (!response.ok) {
    let detail = '';
    try { detail = (await response.text()).slice(0, 300); } catch {}
    console.error('[ArixSchool email] Brevo returned HTTP', response.status, detail);
    fail(502, 'The verification email could not be sent. Check your Brevo sender configuration and try again.', 'EMAIL_FAILED');
  }
}

async function handle(req, res) {
  assertPost(req);
  assertOrigin(req);
  assertSecrets();
  const body = await parseBody(req);
  const action = textField(body.action, 'Action', 1, 40);
  const db = getClient();
  const ip = clientIp(req);

  if (action === 'principal_request_code') {
    await rateLimit(`auth:request-code:ip:${ip}`, 30, 3600, { tier: 'auth-critical' });
    const fullName = textField(body.fullName, 'Full name', 2, 120);
    const email = textField(body.email, 'Email', 5, 254).toLowerCase();
    const password = body.password;
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) fail(400, 'Enter a valid email address.');
    if (!strongPassword(password)) fail(400, 'Use 14–128 characters with uppercase, lowercase, a number, and a symbol; avoid spaces.');
    await rateLimit(`auth:request-code:email:${email}`, 3, 3600, { tier: 'auth-critical' });
    const { data: existing, error: existingError } = await db.from('school_users').select('id').eq('role', 'principal').eq('email', email).maybeSingle();
    if (existingError) throw new Error('principal email lookup failed');
    if (existing) fail(409, 'This email already has a principal account. Sign in instead; account recovery is not enabled.');
    if (shouldRunPeriodic('auth_challenges_sweep', 5 * 60 * 1000)) {
      Promise.allSettled([
        db.from('auth_challenges').delete().lt('expires_at', new Date().toISOString()),
        db.from('auth_challenges').delete().lt('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()).not('consumed_at', 'is', null)
      ]).catch(() => {});
    }
    const hashed = await hashPassword(password);
    const challengeId = crypto.randomUUID();
    const code = String(crypto.randomInt(1000, 10000));
    const { error: removeError } = await db.from('auth_challenges').delete().eq('email', email).is('consumed_at', null);
    if (removeError) throw new Error('challenge cleanup failed');
    const { error: insertError } = await db.from('auth_challenges').insert({
      id: challengeId,
      email,
      full_name: fullName,
      password_salt: hashed.password_salt,
      password_hash: hashed.password_hash,
      code_hash: codeHash(challengeId, code),
      expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString()
    });
    if (insertError) throw new Error('challenge creation failed');
    try {
      await sendVerificationEmail(email, fullName, code);
    } catch (error) {
      await db.from('auth_challenges').delete().eq('id', challengeId).catch(() => {});
      throw error;
    }
    return json(res, 200, { ok: true, challengeId, message: 'Verification code sent. Check your inbox.' });
  }

  if (action === 'principal_verify_code') {
    await rateLimit(`auth:verify-code:ip:${ip}`, 60, 900, { tier: 'auth-critical' });
    const challengeId = textField(body.challengeId, 'Verification session', 36, 36);
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(challengeId)) {
      fail(400, 'The verification session is invalid. Request a new code.');
    }
    const code = String(body.code || '').trim();
    if (!/^\d{4}$/.test(code)) fail(400, 'Enter the 4-digit code from your email.');
    const schoolName = textField(body.schoolName, 'School name', 2, 120);
    await rateLimit(`auth:verify-code:challenge:${challengeId}`, 6, 900, { tier: 'auth-critical' });
    const schoolCode = randomId('ARX-', 8);
    const { data: registration, error } = await db.rpc('complete_principal_registration', {
      p_challenge_id: challengeId,
      p_submitted_code_hash: codeHash(challengeId, code),
      p_school_name: schoolName,
      p_school_code: schoolCode
    });
    if (error) {
      if (error.code === '23505') fail(409, 'This email or generated school ID is already registered. Please sign in or request a new code.');
      throw new Error('registration RPC failed');
    }
    if (!registration || registration.ok !== true) {
      if (registration && registration.error === 'invalid_code') fail(400, 'That code is incorrect. Check the email and try again.');
      if (registration && registration.error === 'too_many_attempts') fail(429, 'Too many incorrect codes. Request a new code.');
      if (registration && registration.error === 'email_registered') fail(409, 'This email already has a principal account. Sign in instead; account recovery is not enabled.');
      fail(400, 'The code has expired or the verification session is invalid. Request a new code.');
    }
    const { data: user, error: userError } = await db.from('school_users').select('id,school_id,role,login_id,email,full_name').eq('id', registration.user_id).single();
    if (userError || !user) throw new Error('new principal lookup failed');
    await createSession(req, res, db, user.id);
    await audit(db, user, 'principal_registered', 'school', registration.school_id, { schoolCode: registration.school_code });
    return json(res, 201, {
      ok: true,
      message: 'School created and email verified.',
      schoolCode: registration.school_code,
      user: { id: user.id, role: user.role, loginId: user.login_id, email: user.email, fullName: user.full_name }
    });
  }

  if (action === 'login') {
    // High campus-NAT IP burst allowance while keeping per-identifier brute-force guard strict (8 / 15m)
    await rateLimit(`auth:login:ip:${ip}`, 600, 900, { tier: 'auth-login' });
    const identifier = textField(body.identifier, 'Email or ID', 3, 254);
    const password = body.password;
    if (typeof password !== 'string' || password.length < 1 || password.length > 128) fail(400, 'Enter your password.');
    const normalized = identifier.includes('@') ? identifier.toLowerCase() : identifier.toUpperCase();
    await rateLimit(`auth:login:identifier:${normalized.toLowerCase()}`, 8, 900, { tier: 'auth-login' });
    let query = db.from('school_users').select('id,school_id,role,login_id,email,full_name,password_salt,password_hash,active');
    query = identifier.includes('@') ? query.eq('role', 'principal').eq('email', normalized) : query.eq('login_id', normalized);
    const { data: userRows, error } = await query.limit(5);
    if (error) {
      console.error('[ArixSchool auth] login lookup failed:', error.code || error.message);
      throw new Error('login lookup failed');
    }
    const user = Array.isArray(userRows) ? (userRows.find(u => u.active !== false) || userRows[0] || null) : null;
    // Throttled expired-session sweep: avoids concurrent table-lock storms when hundreds of users sign in simultaneously
    if (shouldRunPeriodic('login_sessions_sweep', 5 * 60 * 1000)) {
      Promise.resolve(db.from('login_sessions').delete().lt('expires_at', new Date().toISOString())).catch(() => {});
    }
    const valid = user
      ? await verifyPassword(password, user.password_salt, user.password_hash)
      : await verifyPassword(password, '00000000000000000000000000000000', '0'.repeat(128));
    if (!user || !user.active || !valid) fail(401, 'The ID/email or password is incorrect.');
    await createSession(req, res, db, user.id);
    await audit(db, user, 'login', 'session', null, {});
    return json(res, 200, {
      ok: true,
      user: { id: user.id, role: user.role, loginId: user.login_id, email: user.email, fullName: user.full_name }
    });
  }

  if (action === 'me') {
    await rateLimit(`auth:me:ip:${ip}`, 2400, 60);
    const user = await getSessionUser(req, db);
    if (!user) fail(401, 'Please sign in to continue.', 'AUTH_REQUIRED');
    await rateLimit(`auth:me:user:${user.id}`, 180, 60);
    const [school, { data: profile }] = await Promise.all([
      getCachedSchool(db, user.school_id),
      user.role === 'student'
        ? Promise.resolve(db.from('student_profiles').select('class_id,address,mobile,house,date_of_birth').eq('user_id', user.id).maybeSingle()).catch(() => ({ data: null }))
        : Promise.resolve({ data: null })
    ]);
    if (!school) {
      try { await destroySession(req, res, db); } catch {}
      fail(401, 'Please sign in again.', 'AUTH_REQUIRED');
    }
    return json(res, 200, {
      ok: true,
      user: { id: user.id, role: user.role, loginId: user.login_id, email: user.email, fullName: user.full_name, createdAt: user.created_at },
      school,
      studentProfile: profile || null
    });
  }

  if (action === 'logout') {
    await rateLimit(`auth:logout:ip:${ip}`, 600, 60);
    const user = await getSessionUser(req, db).catch(() => null);
    await destroySession(req, res, db);
    if (user) await audit(db, user, 'logout', 'session', null, {});
    return json(res, 200, { ok: true });
  }

  if (action === 'logout_all') {
    await rateLimit(`auth:logout-all:ip:${ip}`, 120, 300, { tier: 'auth-login' });
    const user = await getSessionUser(req, db, { fresh: true });
    if (!user) fail(401, 'Please sign in to continue.', 'AUTH_REQUIRED');
    await rateLimit(`auth:logout-all:user:${user.id}`, 20, 300, { tier: 'auth-login' });
    await destroyAllUserSessions(req, res, db, user.id);
    await audit(db, user, 'logout_all_sessions', 'session', null, {});
    return json(res, 200, { ok: true, message: 'Signed out from all devices.' });
  }

  fail(400, 'Unknown authentication action.');
}

module.exports = async function authHandler(req, res) {
  try {
    return await handle(req, res);
  } catch (error) {
    return sendError(res, error);
  }
};
module.exports.handle = handle;
