import { getApiBaseUrl } from './apiBaseUrl';

export function clearUserSession() {
    localStorage.removeItem('user');
    localStorage.removeItem('token');
    localStorage.removeItem('loan_application_saved_state');
    sessionStorage.clear();
}

export function getUserAccessToken() {
    return String(localStorage.getItem('token') || '').trim();
}

export function buildAuthHeaders(extraHeaders = {}) {
    const token = getUserAccessToken();
    return token
        ? { ...extraHeaders, Authorization: `Bearer ${token}` }
        : { ...extraHeaders };
}

export async function fetchUserDataWithAuth(mobile) {
    const baseUrl = getApiBaseUrl();
    return fetch(`${baseUrl}/api/user-data?mobile=${encodeURIComponent(mobile)}`, {
        headers: buildAuthHeaders()
    });
}
