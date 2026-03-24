import { useEffect } from 'react';
import { useLocation } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';

const HEARTBEAT_INTERVAL_MS = 120000;
const EVENT_DEDUP_WINDOW_MS = 5000;

let lastHeartbeatSignature = '';
let lastHeartbeatSentAt = 0;

const getKioskId = () => {
    const stored = String(localStorage.getItem('kiosk_id') || '').trim();
    const envValue = String(process.env.REACT_APP_KIOSK_ID || '').trim();
    return stored || envValue || '';
};

const buildHeartbeatPayload = (reason, pathname) => ({
    kioskId: getKioskId(),
    reason,
    path: pathname,
    sentAt: new Date().toISOString()
});

const canSendHeartbeat = (signature, force) => {
    if (force) return true;
    const now = Date.now();
    if (signature === lastHeartbeatSignature && now - lastHeartbeatSentAt < EVENT_DEDUP_WINDOW_MS) {
        return false;
    }
    lastHeartbeatSignature = signature;
    lastHeartbeatSentAt = now;
    return true;
};

const postHeartbeat = (reason, pathname, { useBeacon = false, force = false } = {}) => {
    const payload = buildHeartbeatPayload(reason, pathname);
    if (!payload.kioskId) return;

    const signature = `${reason}:${pathname}`;
    if (!canSendHeartbeat(signature, force)) return;

    const baseUrl = getApiBaseUrl();
    const endpoint = `${baseUrl}/api/kiosk/heartbeat`;
    const body = JSON.stringify(payload);

    if (useBeacon && navigator.sendBeacon) {
        const accepted = navigator.sendBeacon(endpoint, new Blob([body], { type: 'application/json' }));
        if (accepted) return;
    }

    fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        keepalive: true
    }).catch(() => {
        // Heartbeat failures should not interrupt the kiosk flow.
    });
};

const KioskHeartbeat = () => {
    const location = useLocation();

    useEffect(() => {
        postHeartbeat('app-load', window.location.pathname, { force: true });

        const intervalId = window.setInterval(() => {
            postHeartbeat('interval', window.location.pathname);
        }, HEARTBEAT_INTERVAL_MS);

        const handleFocus = () => postHeartbeat('focus', window.location.pathname);
        const handleOnline = () => postHeartbeat('online', window.location.pathname, { force: true });
        const handleVisibilityChange = () => {
            if (!document.hidden) {
                postHeartbeat('visibility', window.location.pathname);
            }
        };
        const handlePageHide = () => {
            postHeartbeat('pagehide', window.location.pathname, { useBeacon: true, force: true });
        };

        window.addEventListener('focus', handleFocus);
        window.addEventListener('online', handleOnline);
        window.addEventListener('pagehide', handlePageHide);
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            window.clearInterval(intervalId);
            window.removeEventListener('focus', handleFocus);
            window.removeEventListener('online', handleOnline);
            window.removeEventListener('pagehide', handlePageHide);
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, []);

    useEffect(() => {
        postHeartbeat('route-change', location.pathname, { force: true });
    }, [location.pathname]);

    return null;
};

export default KioskHeartbeat;
