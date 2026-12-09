'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  let activeMode = 'email';

  function showNotice(message, type = '') {
    const element = $('access-message');
    element.textContent = String(message || '');
    element.className = `module-notice${type ? ` ${type}` : ''}`;
    element.hidden = false;
  }

  function clearNotice() {
    const element = $('access-message');
    element.hidden = true;
    element.textContent = '';
    element.className = 'module-notice';
  }

  function setMode(nextMode, updateHash = true) {
    activeMode = nextMode === 'reset' ? 'reset' : 'email';
    const emailMode = activeMode === 'email';
    $('tab-email').classList.toggle('active', emailMode);
    $('tab-reset').classList.toggle('active', !emailMode);
    $('tab-email').setAttribute('aria-selected', String(emailMode));
    $('tab-reset').setAttribute('aria-selected', String(!emailMode));
    $('email-panel').hidden = !emailMode;
    $('reset-panel').hidden = emailMode;
    clearNotice();
    if (updateHash) history.replaceState(null, '', emailMode ? '#email-login' : '#reset');
  }

  const activeAccessRequests = new Map();

  async function send(action, payload) {
    const reqKey = `${action}:${JSON.stringify(payload || {})}`;
    if (activeAccessRequests.has(reqKey)) return activeAccessRequests.get(reqKey);

    const run = (async () => {
      let response;
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 20000) : null;
      try {
        response = await fetch('/api/access', {
          method: 'POST',
          credentials: 'same-origin',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json'
          },
          body: JSON.stringify({ action, ...payload }),
          ...(controller ? { signal: controller.signal } : {})
        });
      } catch (err) {
        if (err && err.name === 'AbortError') {
          throw new Error('The request timed out. Check your internet connection and retry.');
        }
        throw new Error('Network connection failed. Check your internet connection and retry.');
      } finally {
        if (timer) clearTimeout(timer);
      }

      let data = {};
      try {
        data = await response.json();
      } catch {
        // A non-JSON response is handled as a failed request below.
      }
      if (!response.ok || data.ok === false) {
        const error = new Error(data.error || data.message || 'Request failed. Please try again.');
        error.status = response.status;
        throw error;
      }
      return data;
    })();

    activeAccessRequests.set(reqKey, run);
    try {
      return await run;
    } finally {
      activeAccessRequests.delete(reqKey);
    }
  }



  function setFormBusy(form, busy, busyLabel = 'Please wait…') {
    form.querySelectorAll('button[type="submit"]').forEach((button) => {
      if (busy) {
        button.dataset.previousLabel = button.textContent;
        button.textContent = busyLabel;
        button.disabled = true;
      } else {
        button.disabled = false;
        button.textContent = button.dataset.previousLabel || 'Continue';
        delete button.dataset.previousLabel;
      }
    });
  }

  function clearResetInputs() {
    $('reset-code').value = '';
    $('reset-new-password').value = '';
    $('reset-challenge-id').value = '';
  }

  $('tab-email').addEventListener('click', () => setMode('email'));
  $('tab-reset').addEventListener('click', () => setMode('reset'));

  $('email-request-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    setFormBusy(form, true, 'Sending code…');
    clearNotice();
    try {
      const email = String(new FormData(form).get('email') || '').trim();
      const result = await send('request_email_login', { email });
      $('email-challenge-id').value = String(result.challengeId || '');
      $('email-sent-message').textContent = result.message || 'If eligible, a code has been sent.';
      form.hidden = true;
      $('email-verify-form').hidden = false;
      $('email-login-code').focus();
    } catch (error) {
      showNotice(error.message || 'Could not request a sign-in code.', 'error');
    } finally {
      setFormBusy(form, false);
    }
  });

  $('email-verify-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    setFormBusy(form, true, 'Verifying…');
    clearNotice();
    try {
      const formData = new FormData(form);
      const payload = {
        challengeId: String(formData.get('challengeId') || '').trim(),
        code: String(formData.get('code') || '').trim()
      };
      const result = await send('complete_email_login', payload);
      showNotice('Signed in. Opening your workspace…', 'success');
      window.location.assign(result.redirect || '/enterprise.html');
    } catch (error) {
      showNotice(error.message || 'Could not verify the code.', 'error');
    } finally {
      setFormBusy(form, false);
    }
  });

  $('email-resend').addEventListener('click', () => {
    $('email-verify-form').hidden = true;
    $('email-request-form').hidden = false;
    $('email-login-code').value = '';
    $('email-challenge-id').value = '';
    clearNotice();
    $('email-login-address').focus();
  });

  $('reset-request-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    setFormBusy(form, true, 'Sending reset code…');
    clearNotice();
    try {
      const email = String(new FormData(form).get('email') || '').trim();
      const result = await send('request_principal_reset', { email });
      $('reset-challenge-id').value = String(result.challengeId || '');
      $('reset-sent-message').textContent = result.message || 'If eligible, a code has been sent.';
      form.hidden = true;
      $('reset-verify-form').hidden = false;
      $('reset-code').focus();
    } catch (error) {
      showNotice(error.message || 'Could not request a password reset code.', 'error');
    } finally {
      setFormBusy(form, false);
    }
  });

  $('reset-verify-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    const form = event.currentTarget;
    setFormBusy(form, true, 'Resetting password…');
    clearNotice();
    try {
      const formData = new FormData(form);
      const payload = {
        challengeId: String(formData.get('challengeId') || '').trim(),
        code: String(formData.get('code') || '').trim(),
        newPassword: String(formData.get('newPassword') || '')
      };
      const result = await send('complete_principal_reset', payload);
      showNotice(result.message || 'Password reset successfully. Return to principal sign-in.', 'success');
      $('reset-verify-form').hidden = true;
      $('reset-request-form').hidden = false;
      clearResetInputs();

      const oldLink = $('reset-return-link');
      if (oldLink) oldLink.remove();
      const link = document.createElement('a');
      link.id = 'reset-return-link';
      link.className = 'module-link';
      link.href = '/principal.html';
      link.textContent = 'Return to principal sign-in';
      const wrapper = document.createElement('p');
      wrapper.id = 'reset-return-wrapper';
      wrapper.appendChild(link);
      $('reset-return-wrapper')?.remove();
      $('reset-panel').appendChild(wrapper);
    } catch (error) {
      showNotice(error.message || 'Could not reset the password.', 'error');
    } finally {
      setFormBusy(form, false);
    }
  });

  $('reset-resend').addEventListener('click', () => {
    $('reset-verify-form').hidden = true;
    $('reset-request-form').hidden = false;
    clearResetInputs();
    clearNotice();
    $('reset-email-address').focus();
  });

  document.querySelectorAll('.access-code').forEach((input) => {
    input.addEventListener('input', () => {
      input.value = input.value.replace(/\D/g, '').slice(0, 4);
    });
  });

  setMode(window.location.hash === '#reset' ? 'reset' : 'email', false);
})();
