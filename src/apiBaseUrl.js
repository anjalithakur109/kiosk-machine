const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1']);

export function getApiBaseUrl() {
    const envBase = (process.env.REACT_APP_API_BASE_URL || '').trim();
    const host = window.location.hostname;
    const isLocalRuntime = LOCAL_HOSTS.has(host);

    if (envBase) {
        try {
            const parsed = new URL(envBase, window.location.origin);
            const envIsLocal = LOCAL_HOSTS.has(parsed.hostname);
            if (!isLocalRuntime && envIsLocal) {
                // Prevent production/staging builds from calling localhost.
                return '';
            }
        } catch (_err) {
            // Keep envBase when URL parsing fails.
        }
        return envBase.replace(/\/$/, '');
    }

    return isLocalRuntime ? 'http://localhost:5001' : '';
}
