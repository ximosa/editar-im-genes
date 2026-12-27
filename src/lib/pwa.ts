interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: 'accepted' | 'dismissed'; platform: string }>;
}

export function initPWA(): void {
  const installBtn = document.getElementById('pwa-install-btn') as HTMLButtonElement | null;
  const iosDialog = document.getElementById('ios-install-dialog') as HTMLDialogElement | null;
  const iosCloseBtn = document.getElementById('ios-install-close');
  const offlineBanner = document.getElementById('offline-banner');

  // 1. Registro del Service Worker (solo en producción o localhost seguro)
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('./sw.js').catch(() => {
        // Ignorar en entornos embebidos donde SW pueda estar restringido
      });
    });
  }

  // 2. Indicador de conexión offline
  const syncOnlineStatus = () => {
    offlineBanner?.classList.toggle('hidden', navigator.onLine);
  };
  syncOnlineStatus();
  window.addEventListener('online', syncOnlineStatus);
  window.addEventListener('offline', syncOnlineStatus);

  // 3. Botón in-app de instalación (oculto en standalone)
  if (!installBtn) return;

  const isStandalone =
    window.matchMedia('(display-mode: standalone)').matches ||
    (window.navigator as unknown as { standalone?: boolean }).standalone === true;

  if (isStandalone) {
    installBtn.classList.add('hidden');
    return;
  }

  const ua = window.navigator.userAgent.toLowerCase();
  const isIOS = /iphone|ipad|ipod/.test(ua);
  let deferredPrompt: BeforeInstallPromptEvent | null = null;

  if (isIOS) {
    installBtn.classList.remove('hidden');
  }

  window.addEventListener('beforeinstallprompt', (event) => {
    event.preventDefault();
    deferredPrompt = event as BeforeInstallPromptEvent;
    installBtn.classList.remove('hidden');
  });

  window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    installBtn.classList.add('hidden');
    if (iosDialog?.open) iosDialog.close();
  });

  installBtn.addEventListener('click', async () => {
    if (deferredPrompt) {
      await deferredPrompt.prompt();
      const { outcome } = await deferredPrompt.userChoice;
      if (outcome === 'accepted') {
        deferredPrompt = null;
        installBtn.classList.add('hidden');
      }
      return;
    }

    if (isIOS && iosDialog) {
      iosDialog.showModal();
    }
  });

  iosCloseBtn?.addEventListener('click', () => {
    iosDialog?.close();
  });
  iosDialog?.addEventListener('click', (evt) => {
    if (evt.target === iosDialog) iosDialog.close();
  });
}
