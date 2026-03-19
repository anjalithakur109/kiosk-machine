const KIOSK_PAYU_FLAG = String(process.env.REACT_APP_USE_KIOSK_WRAPPER_PAYU || '').trim().toLowerCase();

function isKioskPayuEnabled() {
    return KIOSK_PAYU_FLAG === '1' || KIOSK_PAYU_FLAG === 'true' || KIOSK_PAYU_FLAG === 'yes';
}

function resolveKioskBridge() {
    if (typeof window === 'undefined') return null;
    return window.KioskBridge || window.kioskBridge || null;
}

export function launchPayuInKioskWrapper(params) {
    if (!isKioskPayuEnabled()) {
        return false;
    }

    const bridge = resolveKioskBridge();
    if (bridge && typeof bridge.launchPayuCheckout === 'function') {
        bridge.launchPayuCheckout(params);
        return true;
    }

    if (typeof window !== 'undefined') {
        window.dispatchEvent(new CustomEvent('kiosk:payu-launch', { detail: params }));
        return true;
    }

    return false;
}

export function isKioskWrapperPayuEnabled() {
    return isKioskPayuEnabled();
}
