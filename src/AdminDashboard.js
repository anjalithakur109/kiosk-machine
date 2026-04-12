import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { getApiBaseUrl } from './apiBaseUrl';
import './AdminDashboard.css';

const ADMIN_SESSION_KEY = 'admin_console_session';

function formatDateTime(value) {
  if (!value) return '-';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString('en-IN', {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
}

function StatusTag({ tone = 'pending', children }) {
  return <span className={`status-tag status-${tone}`}>{children}</span>;
}

function JsonBlock({ data }) {
  return (
    <pre className="crif-json-block">
      {JSON.stringify(data || {}, null, 2)}
    </pre>
  );
}

function AdminDashboard() {
  const baseUrl = useMemo(() => getApiBaseUrl(), []);
  const [activeTab, setActiveTab] = useState('crif');
  const [adminSession, setAdminSession] = useState(() => {
    try {
      const raw = localStorage.getItem(ADMIN_SESSION_KEY);
      const parsed = raw ? JSON.parse(raw) : null;
      if (!parsed || !String(parsed.token || '').trim()) return null;
      return parsed;
    } catch (_error) {
      return null;
    }
  });
  const [loginForm, setLoginForm] = useState({ username: '', password: '' });
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState('');

  const [search, setSearch] = useState('');
  const [reportsLoading, setReportsLoading] = useState(false);
  const [reportsError, setReportsError] = useState('');
  const [reports, setReports] = useState([]);
  const [selectedReportId, setSelectedReportId] = useState(null);
  const [selectedReport, setSelectedReport] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState('');
  const getAdminAuthHeaders = useCallback((extraHeaders = {}) => {
    const token = String(adminSession?.token || '').trim();
    return token
      ? { ...extraHeaders, Authorization: `Bearer ${token}` }
      : { ...extraHeaders };
  }, [adminSession]);

  const clearAdminSession = useCallback(() => {
    localStorage.removeItem(ADMIN_SESSION_KEY);
    setAdminSession(null);
    setSelectedReportId(null);
    setSelectedReport(null);
  }, []);

  const handleAdminAuthFailure = useCallback(() => {
    clearAdminSession();
    setLoginError('Your admin session expired. Please sign in again.');
  }, [clearAdminSession]);

  useEffect(() => {
    if (!adminSession) return;
    let cancelled = false;

    const loadReports = async () => {
      setReportsLoading(true);
      setReportsError('');
      try {
        const query = new URLSearchParams({
          page: '1',
          pageSize: '50',
          sortBy: 'created_at',
          sortDir: 'DESC'
        });
        if (search.trim()) query.set('search', search.trim());
        const response = await fetch(`${baseUrl}/api/admin/crif-reports?${query.toString()}`, {
          headers: getAdminAuthHeaders()
        });
        const data = await response.json();
        if (response.status === 401) {
          handleAdminAuthFailure();
          return;
        }
        if (!response.ok || !data.success) {
          throw new Error(data.message || data.error || 'Failed to load CRIF reports');
        }
        if (cancelled) return;
        const nextRows = Array.isArray(data.rows) ? data.rows : [];
        setReports(nextRows);
        if (!selectedReportId && nextRows[0]?.id) {
          setSelectedReportId(nextRows[0].id);
        } else if (selectedReportId && !nextRows.some((item) => item.id === selectedReportId)) {
          setSelectedReportId(nextRows[0]?.id || null);
        }
      } catch (error) {
        if (!cancelled) {
          setReportsError(error.message);
          setReports([]);
        }
      } finally {
        if (!cancelled) {
          setReportsLoading(false);
        }
      }
    };

    loadReports();
    return () => {
      cancelled = true;
    };
  }, [adminSession, baseUrl, search, selectedReportId, getAdminAuthHeaders, handleAdminAuthFailure]);

  useEffect(() => {
    if (!adminSession || !selectedReportId) {
      setSelectedReport(null);
      return;
    }
    let cancelled = false;

    const loadDetail = async () => {
      setDetailLoading(true);
      setDetailError('');
      try {
        const response = await fetch(`${baseUrl}/api/admin/crif-reports/${selectedReportId}`, {
          headers: getAdminAuthHeaders()
        });
        const data = await response.json();
        if (response.status === 401) {
          handleAdminAuthFailure();
          return;
        }
        if (!response.ok || !data.success) {
          throw new Error(data.message || data.error || 'Failed to load CRIF report details');
        }
        if (!cancelled) {
          setSelectedReport(data.report || null);
        }
      } catch (error) {
        if (!cancelled) {
          setDetailError(error.message);
          setSelectedReport(null);
        }
      } finally {
        if (!cancelled) {
          setDetailLoading(false);
        }
      }
    };

    loadDetail();
    return () => {
      cancelled = true;
    };
  }, [adminSession, baseUrl, selectedReportId, getAdminAuthHeaders, handleAdminAuthFailure]);

  const handleLogin = async (event) => {
    event.preventDefault();
    setLoginLoading(true);
    setLoginError('');
    try {
      const response = await fetch(`${baseUrl}/api/admin/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(loginForm)
      });
      const data = await response.json();
      if (!response.ok || !data.success) {
        throw new Error(data.message || data.error || 'Admin login failed');
      }
      if (!String(data.token || '').trim()) {
        throw new Error('Admin session token was not issued');
      }
      const session = {
        username: data.username || loginForm.username,
        role: data.role || 'VIEW_ONLY',
        permissions: data.permissions || null,
        token: data.token || '',
        expiresAt: data.expiresAt || null,
        sessionVersion: data.sessionVersion || 1
      };
      localStorage.setItem(ADMIN_SESSION_KEY, JSON.stringify(session));
      setAdminSession(session);
    } catch (error) {
      setLoginError(error.message);
    } finally {
      setLoginLoading(false);
    }
  };

  const handleLogout = () => {
    clearAdminSession();
  };

  if (!adminSession) {
    return (
      <div className="admin-login-screen">
        {loginLoading ? (
          <div className="app-page-loader-overlay" aria-live="polite" aria-busy="true">
            <div className="app-page-loader-card">
              <span className="app-page-loader-spinner" aria-hidden="true"></span>
              <p>Signing you in...</p>
            </div>
          </div>
        ) : null}
        <form className="admin-login-card" onSubmit={handleLogin}>
          <div className="admin-login-badge">Admin Console</div>
          <h1>Sign In</h1>
          <p>Use your admin credentials to access CRIF data and operations tools.</p>
          <label className="admin-login-field">
            <span>Username</span>
            <input
              type="text"
              value={loginForm.username}
              onChange={(event) => setLoginForm((prev) => ({ ...prev, username: event.target.value }))}
              required
            />
          </label>
          <label className="admin-login-field">
            <span>Password</span>
            <input
              type="password"
              value={loginForm.password}
              onChange={(event) => setLoginForm((prev) => ({ ...prev, password: event.target.value }))}
              required
            />
          </label>
          {loginError ? <div className="admin-login-error">{loginError}</div> : null}
          <button className="setup-btn" type="submit" disabled={loginLoading}>
            {loginLoading ? 'Signing In...' : 'Login'}
          </button>
        </form>
      </div>
    );
  }

  return (
    <div className="admin-layout">
      <aside className="admin-sidebar">
        <div className="admin-logo">
          <div className="logo-icon">A</div>
          <div>
            <div className="logo-text">Admin</div>
            <div className="admin-subtitle">{adminSession.username}</div>
          </div>
        </div>

        <div
          className={`nav-item ${activeTab === 'crif' ? 'active' : ''}`}
          onClick={() => setActiveTab('crif')}
          role="button"
          tabIndex={0}
        >
          <span>CRIF Data</span>
        </div>

        <button className="admin-logout-btn" onClick={handleLogout}>
          Logout
        </button>
      </aside>

      <main className="admin-content">
        <div className="admin-header">
          <div className="header-text">
            <h1>CRIF Data</h1>
            <p>Browse stored CRIF bureau checks, inspect parsed JSON, and open the stored report file.</p>
          </div>
        </div>

        <div className="crif-toolbar">
          <input
            className="crif-search-input"
            type="text"
            placeholder="Search by mobile, PAN, inquiry ref, applicant"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
        </div>

        <div className="crif-layout">
          <section className="table-container crif-list-panel">
            <div className="crif-panel-header">
              <h2>Reports</h2>
              <span>{reports.length} items</span>
            </div>
            {reportsLoading ? <div className="crif-empty">Loading reports...</div> : null}
            {reportsError ? <div className="crif-empty crif-error">{reportsError}</div> : null}
            {!reportsLoading && !reportsError && !reports.length ? <div className="crif-empty">No CRIF reports found.</div> : null}
            {!reportsLoading && reports.length ? (
              <div className="crif-list">
                {reports.map((report) => (
                  <button
                    key={report.id}
                    className={`crif-list-item ${selectedReportId === report.id ? 'active' : ''}`}
                    onClick={() => setSelectedReportId(report.id)}
                  >
                    <div className="crif-list-top">
                      <strong>{report.applicant_name || report.user_full_name || report.pan_number || `Report ${report.id}`}</strong>
                      <StatusTag tone={report.bureau_status === 'SUCCESS' ? 'active' : 'pending'}>
                        {report.bureau_status || 'UNKNOWN'}
                      </StatusTag>
                    </div>
                    <div className="crif-list-meta">
                      <span>{report.mobile_number || '-'}</span>
                      <span>{report.credit_score ?? '-'}</span>
                    </div>
                    <div className="crif-list-submeta">
                      <span>{report.inquiry_ref_no || '-'}</span>
                      <span>{formatDateTime(report.created_at)}</span>
                    </div>
                  </button>
                ))}
              </div>
            ) : null}
          </section>

          <section className="table-container crif-detail-panel">
            {detailLoading ? <div className="crif-empty">Loading CRIF detail...</div> : null}
            {detailError ? <div className="crif-empty crif-error">{detailError}</div> : null}
            {!detailLoading && !detailError && !selectedReport ? <div className="crif-empty">Select a report to view details.</div> : null}
            {!detailLoading && selectedReport ? (
              <div className="crif-detail-body">
                <div className="crif-panel-header">
                  <div>
                    <h2>{selectedReport.applicant_name || selectedReport.user_full_name || 'CRIF Detail'}</h2>
                    <p className="crif-detail-caption">Inquiry Ref: {selectedReport.inquiry_ref_no || '-'}</p>
                  </div>
                  <div className="crif-action-row">
                    <a
                      className="setup-btn crif-action-link"
                      href={`${baseUrl}${selectedReport.view_url}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      View Report
                    </a>
                    <a
                      className="setup-btn crif-action-link"
                      href={`${baseUrl}${selectedReport.download_url}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      Download
                    </a>
                  </div>
                </div>

                <div className="crif-summary-grid">
                  <div className="stat-card">
                    <span className="stat-label">Mobile</span>
                    <div className="stat-value crif-mini-value">{selectedReport.mobile_number || '-'}</div>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">PAN</span>
                    <div className="stat-value crif-mini-value">{selectedReport.pan_number || '-'}</div>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Credit Score</span>
                    <div className="stat-value">{selectedReport.credit_score ?? '-'}</div>
                  </div>
                  <div className="stat-card">
                    <span className="stat-label">Report Type</span>
                    <div className="stat-value crif-mini-value">{selectedReport.decoded_report_type || (selectedReport.has_html_report ? 'html' : '-')}</div>
                  </div>
                </div>

                <div className="crif-json-sections">
                  <div className="crif-json-card">
                    <div className="crif-json-title">Parsed Summary JSON</div>
                    <JsonBlock data={selectedReport.parsed_summary} />
                  </div>
                  <div className="crif-json-card">
                    <div className="crif-json-title">Request Payload</div>
                    <JsonBlock data={selectedReport.request_payload} />
                  </div>
                  <div className="crif-json-card">
                    <div className="crif-json-title">Response Payload</div>
                    <JsonBlock data={selectedReport.response_payload} />
                  </div>
                </div>
              </div>
            ) : null}
          </section>
        </div>
      </main>
    </div>
  );
}

export default AdminDashboard;
