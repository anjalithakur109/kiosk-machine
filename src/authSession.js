import { getApiBaseUrl } from './apiBaseUrl';

export function compactUserForStorage(user) {
    if (!user || typeof user !== 'object') return user;

    const compacted = { ...user };

    if (compacted.latest_sanction_letter && typeof compacted.latest_sanction_letter === 'object') {
        compacted.latest_sanction_letter = {
            ...compacted.latest_sanction_letter,
            html: null
        };
    }

    if (compacted.credit_report && typeof compacted.credit_report === 'object') {
        const creditReport = { ...compacted.credit_report };
        if ('report_html' in creditReport) creditReport.report_html = null;
        if ('parsed_summary' in creditReport && creditReport.parsed_summary && typeof creditReport.parsed_summary === 'object') {
            creditReport.parsed_summary = { ...creditReport.parsed_summary };
        }
        compacted.credit_report = creditReport;
    }

    return compacted;
}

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
