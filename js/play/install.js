// "Add to home screen" tip for phones. Opened from the home screen, the game
// runs full screen with no browser toolbars.
//   iPhone/iPad Safari: there's no install button a page can show, so we
//                       explain the Share → Add to Home Screen steps.
//   Android Chrome:     the browser offers an install prompt we can trigger.
//   Already installed, desktop, or dismissed: nothing.

const SHARE_ICON = `<svg class="share-ico" viewBox="0 0 24 24" aria-label="Share"><path d="M12 3v12M7.5 7.5 12 3l4.5 4.5M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

export function isStandalone() {
  return navigator.standalone === true || matchMedia('(display-mode: standalone), (display-mode: fullscreen)').matches;
}

export function isIOS() {
  return /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
}

export function setupInstallTip({ storageKey }) {
  const tips = [...document.querySelectorAll('[data-install-tip]')];
  const dismissed = () => {
    try { return localStorage.getItem(storageKey) === 'dismissed'; } catch { return false; }
  };
  const hideAll = () => tips.forEach((t) => (t.hidden = true));
  if (isStandalone() || dismissed()) return hideAll();

  let deferredPrompt = null;
  const close = `<button class="tip-close" data-tip-close aria-label="Dismiss">✕</button>`;
  const iosHtml = `<p><b>Play full screen:</b> tap Share ${SHARE_ICON} then <b>Add to Home Screen</b>. ` +
    `Open Tile Rummy from your home screen and join with the same name; you'll get your seat back.</p>${close}`;
  const androidHtml = `<p><b>Play full screen:</b> install Tile Rummy on this phone. ` +
    `Open it from your home screen and join with the same name; you'll get your seat back.</p>` +
    `<button class="chip tip-install" data-tip-install>Install</button>${close}`;

  const show = (html) => tips.forEach((t) => {
    t.innerHTML = html;
    t.hidden = false;
  });

  if (isIOS()) show(iosHtml);
  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    if (!dismissed()) show(androidHtml);
  });
  window.addEventListener('appinstalled', hideAll);

  document.addEventListener('click', async (e) => {
    if (e.target.closest('[data-tip-close]')) {
      try { localStorage.setItem(storageKey, 'dismissed'); } catch {}
      hideAll();
    } else if (e.target.closest('[data-tip-install]') && deferredPrompt) {
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch {}
      deferredPrompt = null;
      hideAll();
    }
  });
}
