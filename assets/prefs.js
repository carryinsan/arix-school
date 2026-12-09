'use strict';
(() => {
  const KEY_DEVICE = 'arix_pref_device';
  const KEY_ROLE = 'arix_pref_role';

  const ROLE_URLS = {
    principal: { desktop: '/principal.html', mobile: '/mprincipal.html' },
    teacher: { desktop: '/teacher.html', mobile: '/mteacher.html' },
    student: { desktop: '/student.html', mobile: '/mstudent.html' },
    parent: { desktop: '/parent.html', mobile: '/mparent.html' },
    staff: { desktop: '/account-access.html#email-login', mobile: '/account-access.html#email-login' },
    librarian: { desktop: '/librarian.html', mobile: '/librarian.html' },
    accountant: { desktop: '/fees.html', mobile: '/fees.html' },
    transport_manager: { desktop: '/transport.html', mobile: '/transport.html' },
    hr_manager: { desktop: '/staff.html', mobile: '/staff.html' },
    admissions_officer: { desktop: '/admissions.html', mobile: '/admissions.html' }
  };

  function safeGet(key) {
    try { return localStorage.getItem(key) || ''; } catch { return ''; }
  }

  function safeSet(key, val) {
    try {
      if (val) localStorage.setItem(key, val);
      else localStorage.removeItem(key);
    } catch {}
  }

  function detectDevice() {
    try {
      if (window.matchMedia && window.matchMedia('(max-width: 820px)').matches) return 'mobile';
      if ((navigator.maxTouchPoints || 0) > 0 && window.innerWidth <= 900) return 'mobile';
    } catch {}
    return 'desktop';
  }

  function getDevice() {
    const d = safeGet(KEY_DEVICE);
    return (d === 'mobile' || d === 'desktop') ? d : '';
  }

  function setDevice(d) {
    if (d === 'mobile' || d === 'desktop') safeSet(KEY_DEVICE, d);
  }

  function getRole() {
    const r = safeGet(KEY_ROLE).toLowerCase();
    return Object.prototype.hasOwnProperty.call(ROLE_URLS, r) ? r : '';
  }

  function setRole(r) {
    const clean = String(r || '').trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(ROLE_URLS, clean)) safeSet(KEY_ROLE, clean);
  }

  function clearAll() {
    safeSet(KEY_DEVICE, '');
    safeSet(KEY_ROLE, '');
  }

  function urlFor(role, device) {
    const r = String(role || '').toLowerCase();
    const d = (device === 'mobile' || device === 'desktop') ? device : detectDevice();
    const map = ROLE_URLS[r];
    if (!map) return d === 'mobile' ? '/mschool.html?choose=1' : '/school.html?choose=1';
    return map[d] || map.desktop;
  }

  async function checkActiveSession() {
    try {
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      const timer = controller ? setTimeout(() => controller.abort(), 3500) : null;
      const res = await fetch('/api/auth', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ action: 'me' }),
        ...(controller ? { signal: controller.signal } : {})
      });
      if (timer) clearTimeout(timer);
      if (!res.ok) return null;
      const data = await res.json();
      return data && data.user ? data.user : null;
    } catch {
      return null;
    }
  }

  function roleLabel(r) {
    const labels = {
      principal: 'Principal',
      teacher: 'Teacher',
      student: 'Student',
      parent: 'Parent / Family',
      staff: 'Staff & Teams',
      librarian: 'Librarian',
      accountant: 'Fees & Finance',
      transport_manager: 'Transport',
      hr_manager: 'Staff & HR',
      admissions_officer: 'Admissions'
    };
    return labels[String(r || '').toLowerCase()] || 'Workspace';
  }

  function autoRememberCurrentPage() {
    const path = String(location.pathname || '').toLowerCase();
    const pageMap = {
      '/principal.html': ['principal', 'desktop'],
      '/mprincipal.html': ['principal', 'mobile'],
      '/teacher.html': ['teacher', 'desktop'],
      '/mteacher.html': ['teacher', 'mobile'],
      '/student.html': ['student', 'desktop'],
      '/mstudent.html': ['student', 'mobile'],
      '/parent.html': ['parent', 'desktop'],
      '/mparent.html': ['parent', 'mobile']
    };
    const match = pageMap[path];
    if (match) {
      setRole(match[0]);
      setDevice(match[1]);
    }
  }

  async function initChooserPage() {
    const path = String(location.pathname || '').toLowerCase();
    const isIndex = path === '/' || path === '/index.html' || path === '';
    const isMobileChooser = path === '/mschool.html';
    const isDesktopChooser = path === '/school.html';
    if (!isIndex && !isMobileChooser && !isDesktopChooser) return;

    const params = new URLSearchParams(location.search);
    if (params.get('reset') === '1') clearAll();
    const forceChoose = params.get('choose') === '1' || params.get('reset') === '1';

    if (!forceChoose) {
      const savedDevice = getDevice();
      const savedRole = getRole();

      // 1. If we already have saved preferences, route immediately without waiting
      if (isIndex && savedDevice && savedRole) {
        location.replace(urlFor(savedRole, savedDevice));
        return;
      }
      if ((isMobileChooser || isDesktopChooser) && savedRole) {
        const targetDevice = isMobileChooser ? 'mobile' : 'desktop';
        setDevice(targetDevice);
        location.replace(urlFor(savedRole, targetDevice));
        return;
      }

      // 2. Otherwise check if an active session cookie exists
      const user = await checkActiveSession();
      if (user && user.role) {
        const dev = savedDevice || (isMobileChooser ? 'mobile' : isDesktopChooser ? 'desktop' : detectDevice());
        setRole(user.role);
        setDevice(dev);
        location.replace(urlFor(user.role, dev));
        return;
      }

      // 3. On index, if only device is saved, jump to that device's role chooser
      if (isIndex && savedDevice) {
        location.replace(savedDevice === 'mobile' ? '/mschool.html' : '/school.html');
        return;
      }
    }

    // Reveal chooser UI cleanly (prevents flash before redirect)
    document.documentElement.classList.add('chooser-ready');

    // Wire up unified index.html (device toggle + role cards)
    let activeDevice = getDevice() || (isMobileChooser ? 'mobile' : isDesktopChooser ? 'desktop' : detectDevice());
    const deviceButtons = document.querySelectorAll('[data-pref-device]');
    const detectedBadge = document.getElementById('pref-detected-hint');

    function syncDeviceUI(dev) {
      activeDevice = dev;
      deviceButtons.forEach(btn => {
        const isSel = btn.dataset.prefDevice === dev;
        btn.classList.toggle('active', isSel);
        btn.setAttribute('aria-pressed', String(isSel));
      });
      if (detectedBadge) {
        detectedBadge.textContent = dev === 'mobile' ? 'Mobile layout selected' : 'Desktop layout selected';
      }
    }

    if (deviceButtons.length) {
      syncDeviceUI(activeDevice);
      deviceButtons.forEach(btn => {
        btn.addEventListener('click', () => {
          const dev = btn.dataset.prefDevice;
          setDevice(dev);
          syncDeviceUI(dev);
        });
      });
    }

    // Wire up role cards on index.html, school.html, mschool.html
    document.querySelectorAll('[data-pref-role]').forEach(link => {
      link.addEventListener('click', e => {
        const role = link.dataset.prefRole;
        const dev = isMobileChooser ? 'mobile' : isDesktopChooser ? 'desktop' : activeDevice;
        setDevice(dev);
        setRole(role);
        if (isIndex) {
          e.preventDefault();
          location.href = urlFor(role, dev);
        }
      });
    });

    // Show saved preference banner if user came with ?choose=1
    const savedBanner = document.getElementById('pref-saved-banner');
    if (savedBanner) {
      const sr = getRole();
      const sd = getDevice();
      if (sr || sd) {
        savedBanner.hidden = false;
        const textEl = savedBanner.querySelector('[data-pref-summary]');
        if (textEl) {
          textEl.textContent = `Saved: ${sr ? roleLabel(sr) : 'Role not set'} · ${sd === 'mobile' ? 'Mobile' : sd === 'desktop' ? 'Desktop' : 'Auto'}`;
        }
        savedBanner.querySelector('[data-pref-clear]')?.addEventListener('click', () => {
          clearAll();
          savedBanner.hidden = true;
        });
      }
    }
  }

  autoRememberCurrentPage();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initChooserPage);
  } else {
    initChooserPage();
  }

  window.ArixPrefs = {
    getDevice,
    setDevice,
    getRole,
    setRole,
    clearAll,
    detectDevice,
    urlFor,
    roleLabel
  };
})();
