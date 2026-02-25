import React, { useState, useEffect, useCallback } from 'react';
import AdminLogin from './AdminLogin';
import './AdminDashboard.css';

const AdminDashboard = () => {
    const [activeTab, setActiveTab] = useState('overview');
    const [stats, setStats] = useState(null);
    const [data, setData] = useState([]);
    const [loading, setLoading] = useState(true);
    const [partialData, setPartialData] = useState(false);
    const [loadError, setLoadError] = useState('');
    const [isSidebarCollapsed, setIsSidebarCollapsed] = useState(false);
    const [pagination, setPagination] = useState({ page: 1, pageSize: 20, total: 0, totalPages: 1 });
    const [tableQuery, setTableQuery] = useState({ page: 1, pageSize: 20, search: '', sortBy: '', sortDir: 'DESC', status: '', action: '' });
    const [observability, setObservability] = useState(null);
    const [reports, setReports] = useState(null);
    const [reportRangeDays, setReportRangeDays] = useState(30);
    const [selectedAdminIds, setSelectedAdminIds] = useState([]);
    const [bulkAction, setBulkAction] = useState('ACTIVATE');
    const [bulkModule, setBulkModule] = useState('clients');
    const [bulkExpiry, setBulkExpiry] = useState('');
    const [approvalForm, setApprovalForm] = useState({ secondApprover: '', approvalCode: '' });
    const [anomalies, setAnomalies] = useState([]);

    const [adminRole, setAdminRole] = useState(localStorage.getItem('admin_role'));
    const [adminUser, setAdminUser] = useState(localStorage.getItem('admin_user'));
    const [token, setToken] = useState(localStorage.getItem('admin_token'));
    const [permissions, setPermissions] = useState(() => {
        try { return JSON.parse(localStorage.getItem('admin_permissions')) || {}; } catch { return {}; }
    });

    const [showCreateModal, setShowCreateModal] = useState(false);
    const [newAdmin, setNewAdmin] = useState({ username: '', password: '', mobile: '', role: 'VIEW_ONLY', expires_at: '' });

    // Edit modal state
    const [showEditModal, setShowEditModal] = useState(false);
    const [editingAdmin, setEditingAdmin] = useState(null);
    const [editDraft, setEditDraft] = useState(null); // local draft, not saved until Save is clicked
    const [isSaving, setIsSaving] = useState(false);
    const [saveSuccess, setSaveSuccess] = useState(false);

    // Custom confirmations inside modal
    const [pendingAction, setPendingAction] = useState(null); // { type: 'toggle'|'reset'|'delete', newPassword: '' }
    const [newPassword, setNewPassword] = useState('');

    // Delete confirmation dialog state
    const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
    const [deleteTarget, setDeleteTarget] = useState(null);
    const [showClientModal, setShowClientModal] = useState(false);
    const [clientDetails, setClientDetails] = useState(null);
    const [clientControlDraft, setClientControlDraft] = useState({ is_blocked: false, risk_level: 'LOW', admin_note: '' });
    const [clientLoading, setClientLoading] = useState(false);
    const [clientSaving, setClientSaving] = useState(false);
    const [clientModalWarning, setClientModalWarning] = useState('');

    const baseUrl = process.env.REACT_APP_API_BASE_URL || (window.location.hostname === 'localhost' ? 'http://localhost:5001' : '');

    useEffect(() => {
        setAdminRole(localStorage.getItem('admin_role'));
        setAdminUser(localStorage.getItem('admin_user'));
        try { setPermissions(JSON.parse(localStorage.getItem('admin_permissions')) || {}); } catch { setPermissions({}); }
    }, [token]);

    useEffect(() => {
        setTableQuery(prev => ({ ...prev, page: 1 }));
        setSelectedAdminIds([]);
    }, [activeTab]);

    const fetchStats = useCallback(async () => {
        try {
            const r = await fetch(`${baseUrl}/api/admin/stats`);
            const d = await r.json();
            if (d.success) setStats(d.stats);
        } catch (err) { console.error(err); }
    }, [baseUrl]);

    const fetchTabData = useCallback(async (tab) => {
        setLoading(true);
        setLoadError('');
        setPartialData(false);
        const map = { clients: '/api/admin/clients', kiosks: '/api/admin/kiosks', applications: '/api/admin/applications', admins: '/api/admin/admins', otpLeads: '/api/admin/otp-leads', auditLogs: '/api/admin/audit-logs', health: '/api/admin/observability', reports: '/api/admin/reports' };
        const endpoint = map[tab];
        if (!endpoint) { setLoading(false); return; }
        try {
            const params = new URLSearchParams();
            params.set('page', String(tableQuery.page));
            params.set('pageSize', String(tableQuery.pageSize));
            if (tableQuery.search) params.set('search', tableQuery.search);
            if (tableQuery.sortBy) params.set('sortBy', tableQuery.sortBy);
            if (tableQuery.sortDir) params.set('sortDir', tableQuery.sortDir);
            if (tableQuery.status) params.set('status', tableQuery.status);
            if (tableQuery.action) params.set('action', tableQuery.action);
            if (tab === 'reports') params.set('rangeDays', String(reportRangeDays));
            const query = (tab === 'overview' || tab === 'health') ? '' : `?${params.toString()}`;
            const r = await fetch(`${baseUrl}${endpoint}${query}`);
            const d = await r.json();
            if (d.success) {
                if (tab === 'health') {
                    setObservability(d.observability || null);
                    setData([]);
                } else if (tab === 'reports') {
                    setReports(d.reports || null);
                    setData([]);
                } else {
                    const dataMap = { clients: d.clients, kiosks: d.kiosks, applications: d.applications, admins: d.admins, otpLeads: d.leads, auditLogs: d.logs };
                    setData(dataMap[tab] || d.rows || []);
                    setPagination(d.pagination || { page: 1, pageSize: 20, total: (d.rows || []).length, totalPages: 1 });
                    if (tab === 'auditLogs') setAnomalies(d.anomalies || []);
                }
            } else {
                throw new Error(d.error || d.message || 'Failed to load tab data');
            }
        } catch (err) {
            if (tab === 'health') {
                try {
                    const fallback = await fetch(`${baseUrl}/api/health`);
                    const health = await fallback.json();
                    setObservability({
                        apiLatencyMs: 0,
                        dbHealth: health.db === 'ok' ? 'healthy' : 'error',
                        errorRatePct: 0,
                        smsProvider: { status: 'unknown', latencyMs: null },
                        lastFailedJobs: []
                    });
                    setLoadError('Using fallback health endpoint.');
                    setPartialData(true);
                    return;
                } catch (_fallbackErr) {
                    // keep original error handling below
                }
            }
            console.error(err);
            setLoadError(err.message || 'Failed to fetch data');
            if (data.length > 0) setPartialData(true);
        } finally { setLoading(false); }
    }, [baseUrl, tableQuery, reportRangeDays, data.length]);

    useEffect(() => { if (token) { fetchStats(); } }, [token, fetchStats]);
    useEffect(() => { if (token) { fetchTabData(activeTab); } }, [activeTab, token, fetchTabData, tableQuery, reportRangeDays]);

    const handleLogout = () => {
        ['admin_token', 'admin_role', 'admin_user', 'admin_permissions'].forEach(k => localStorage.removeItem(k));
        setToken(null);
    };

    if (!token) return <AdminLogin onLoginSuccess={() => setToken(localStorage.getItem('admin_token'))} />;

    const hasPermission = (tabKey) => adminRole === 'SUPER_ADMIN' || permissions[tabKey] === true;
    const getInitials = (username) => {
        const safeName = (username || '').trim();
        return safeName ? safeName.slice(0, 2).toUpperCase() : 'NA';
    };
    const formatDate = (value, withTime = false) => {
        if (!value) return '—';
        const dt = new Date(value);
        if (Number.isNaN(dt.getTime())) return '—';
        return withTime ? dt.toLocaleString() : dt.toLocaleDateString();
    };
    const isPastDate = (value) => {
        if (!value) return false;
        const dt = new Date(value);
        if (Number.isNaN(dt.getTime())) return false;
        return dt < new Date();
    };

    const openClientModal = async (clientRow) => {
        const clientId = clientRow?.id;
        if (!clientId) {
            alert('Client id missing for this row.');
            return;
        }
        setShowClientModal(true);
        setClientLoading(true);
        setClientModalWarning('');
        setClientDetails({
            user: {
                id: clientRow.id,
                full_name: clientRow.full_name || '',
                mobile_number: clientRow.mobile_number || '',
                email: clientRow.email || '',
                pan_number: clientRow.pan_number || '',
                kiosk_name: clientRow.kiosk_name || '',
                created_at: clientRow.created_at || null,
                is_blocked: clientRow.is_blocked || 0,
                risk_level: clientRow.risk_level || 'LOW',
                admin_note: clientRow.admin_note || ''
            },
            pan: null,
            applications: [],
            documents: []
        });
        setClientControlDraft({
            is_blocked: Boolean(clientRow?.is_blocked),
            risk_level: clientRow?.risk_level || 'LOW',
            admin_note: clientRow?.admin_note || ''
        });
        try {
            const r = await fetch(`${baseUrl}/api/admin/client/${clientId}/details`);
            if (!r.ok) {
                throw new Error(`details endpoint returned ${r.status}`);
            }
            const d = await r.json();
            if (d.success) {
                setClientDetails(d.details);
                setClientControlDraft({
                    is_blocked: Boolean(d.details?.user?.is_blocked),
                    risk_level: d.details?.user?.risk_level || 'LOW',
                    admin_note: d.details?.user?.admin_note || ''
                });
            } else {
                setClientModalWarning(d.message || d.error || 'Detailed client API failed. Showing basic profile only.');
            }
        } catch {
            setClientModalWarning('Detailed API unavailable. Showing basic client info from table data.');
        } finally {
            setClientLoading(false);
        }
    };

    const saveClientControls = async () => {
        if (!clientDetails?.user?.id) return;
        setClientSaving(true);
        try {
            const r = await fetch(`${baseUrl}/api/admin/client/update-controls`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: clientDetails.user.id,
                    ...clientControlDraft,
                    performedBy: adminUser
                })
            });
            const d = await r.json();
            if (d.success) {
                setData(prev => prev.map(u => String(u.id) === String(clientDetails.user.id) ? { ...u, ...d.client } : u));
                setClientDetails(prev => ({ ...prev, user: { ...prev.user, ...d.client } }));
                alert('Client controls updated');
            } else {
                alert(d.message || d.error || 'Failed to update client controls');
            }
        } catch {
            alert('Server error while saving controls');
        } finally {
            setClientSaving(false);
        }
    };

    // --- Create Admin ---
    const handleCreateAdmin = async (e) => {
        e.preventDefault();
        try {
            const r = await fetch(`${baseUrl}/api/admin/create`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ ...newAdmin, performedBy: adminUser })
            });
            const d = await r.json();
            if (d.success) {
                setShowCreateModal(false);
                setNewAdmin({ username: '', password: '', mobile: '', role: 'VIEW_ONLY', expires_at: '' });
                fetchTabData('admins');
            } else alert(d.error || 'Failed to create admin');
        } catch { alert('Server error'); }
    };

    // --- Open Edit Modal (initialise draft) ---
    const openEditModal = (adm) => {
        let perms = {};
        try { perms = typeof adm.permissions === 'string' ? JSON.parse(adm.permissions) : (adm.permissions || {}); } catch { perms = {}; }
        setEditingAdmin(adm);
        const expiry = adm?.expires_at ? String(adm.expires_at).split('T')[0] : '';
        setEditDraft({ role: adm?.role || 'VIEW_ONLY', permissions: perms, expires_at: expiry });
        setPendingAction(null);
        setNewPassword('');
        setApprovalForm({ secondApprover: '', approvalCode: '' });
        setSaveSuccess(false);
        setShowEditModal(true);
    };

    // --- Save Profile (role + permissions + expiry) ---
    const handleSaveProfile = async () => {
        if (!editingAdmin || !editDraft) return;
        const isEscalation = editingAdmin.role !== 'SUPER_ADMIN' && editDraft.role === 'SUPER_ADMIN';
        if (isEscalation && (!approvalForm.secondApprover || !approvalForm.approvalCode)) {
            alert('Role escalation requires second approver and approval OTP.');
            return;
        }
        setIsSaving(true);
        setSaveSuccess(false);
        try {
            const r = await fetch(`${baseUrl}/api/admin/update-profile`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: editingAdmin.id,
                    role: editDraft.role,
                    permissions: editDraft.permissions,
                    expires_at: editDraft.expires_at,
                    performedBy: adminUser,
                    secondApprover: approvalForm.secondApprover,
                    approvalCode: approvalForm.approvalCode
                })
            });
            const d = await r.json();
            if (d.success) {
                setSaveSuccess(true);
                // Sync the master data list
                setData(prev => prev.map(a => String(a.id) === String(editingAdmin.id)
                    ? { ...a, role: editDraft.role, permissions: editDraft.permissions, expires_at: editDraft.expires_at }
                    : a
                ));
                setEditingAdmin(prev => ({ ...prev, role: editDraft.role, permissions: editDraft.permissions, expires_at: editDraft.expires_at }));
                setTimeout(() => setSaveSuccess(false), 3000);
            } else alert(d.error || 'Save failed');
        } catch { alert('Server error'); } finally { setIsSaving(false); }
    };

    // --- Toggle Status ---
    const confirmToggleStatus = async () => {
        const newStatus = !editingAdmin.is_active;
        try {
            const r = await fetch(`${baseUrl}/api/admin/toggle-status`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: editingAdmin.id, is_active: newStatus, performedBy: adminUser })
            });
            const d = await r.json();
            if (d.success) {
                const updated = { ...editingAdmin, is_active: newStatus ? 1 : 0 };
                setEditingAdmin(updated);
                setData(prev => prev.map(a => String(a.id) === String(editingAdmin.id) ? updated : a));
            } else alert(d.message || 'Failed');
        } catch { alert('Server error'); } finally { setPendingAction(null); }
    };

    // --- Reset Password ---
    const confirmResetPassword = async () => {
        if (!newPassword || newPassword.length < 4) { alert('Password must be at least 4 characters'); return; }
        try {
            const r = await fetch(`${baseUrl}/api/admin/reset-password`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id: editingAdmin.id, password: newPassword, performedBy: adminUser })
            });
            const d = await r.json();
            if (d.success) { setPendingAction(null); setNewPassword(''); alert('Password updated successfully!'); }
            else alert(d.error || 'Failed');
        } catch { alert('Server error'); }
    };

    // --- Delete Admin ---
    const initiateDelete = (adm) => {
        setDeleteTarget(adm);
        setApprovalForm({ secondApprover: '', approvalCode: '' });
        setShowDeleteConfirm(true);
    };

    const confirmDelete = async () => {
        if (!deleteTarget) return;
        if (!approvalForm.secondApprover || !approvalForm.approvalCode) {
            alert('Second approver and approval OTP are required.');
            return;
        }
        try {
            const r = await fetch(`${baseUrl}/api/admin/delete`, {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    id: deleteTarget.id,
                    performedBy: adminUser,
                    secondApprover: approvalForm.secondApprover,
                    approvalCode: approvalForm.approvalCode
                })
            });
            const d = await r.json();
            if (d.success) {
                setShowDeleteConfirm(false);
                setShowEditModal(false);
                setDeleteTarget(null);
                setApprovalForm({ secondApprover: '', approvalCode: '' });
                fetchTabData('admins');
            } else alert(d.message || 'Failed to delete');
        } catch { alert('Server error'); }
    };

    const requestApprovalOtp = async (action, targetAdminId) => {
        if (!approvalForm.secondApprover) {
            alert('Enter second approver username first');
            return;
        }
        try {
            const r = await fetch(`${baseUrl}/api/admin/approval/request`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    action,
                    targetAdminId,
                    requestedBy: adminUser,
                    secondApprover: approvalForm.secondApprover
                })
            });
            const d = await r.json();
            if (d.success) {
                alert(`Approval OTP generated. Dev OTP: ${d.devOtp}`);
            } else {
                alert(d.message || d.error || 'Could not request approval OTP');
            }
        } catch {
            alert('Server error');
        }
    };

    const runBulkAction = async () => {
        if (!selectedAdminIds.length) {
            alert('Select at least one admin account.');
            return;
        }
        const payload = {};
        if (bulkAction === 'SET_EXPIRY') payload.expires_at = bulkExpiry || null;
        if (bulkAction === 'GRANT_MODULE' || bulkAction === 'REVOKE_MODULE') payload.module = bulkModule;
        try {
            const r = await fetch(`${baseUrl}/api/admin/bulk`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ adminIds: selectedAdminIds, action: bulkAction, payload, performedBy: adminUser })
            });
            const d = await r.json();
            if (d.success) {
                alert(`${d.appliedCount} account(s) updated.`);
                setSelectedAdminIds([]);
                fetchTabData('admins');
            } else {
                alert(d.message || d.error || 'Bulk action failed');
            }
        } catch {
            alert('Server error');
        }
    };

    const toggleAdminSelection = (adminId) => {
        setSelectedAdminIds(prev => prev.includes(adminId) ? prev.filter(id => id !== adminId) : [...prev, adminId]);
    };

    const exportAuditCsv = () => {
        window.open(`${baseUrl}/api/admin/audit-logs/export.csv`, '_blank');
    };

    const exportReportCsv = (type) => {
        window.open(`${baseUrl}/api/admin/reports/export.csv?type=${encodeURIComponent(type)}&rangeDays=${reportRangeDays}`, '_blank');
    };

    // ==================== RENDER FUNCTIONS ====================

    const renderOverview = () => (
        <div className="overview-page">
            <div className="stats-grid">
                <div className="stat-card"><span className="stat-label">Total Users</span><div className="stat-value">{stats?.totalUsers || 0}</div></div>
                <div className="stat-card"><span className="stat-label">Incomplete Leads</span><div className="stat-value">{stats?.totalLeads || 0}</div></div>
                <div className="stat-card"><span className="stat-label">Active Kiosks</span><div className="stat-value">{stats?.totalKiosks || 0}</div></div>
                <div className="stat-card"><span className="stat-label">Applications</span><div className="stat-value">{stats?.totalApplications || 0}</div></div>
            </div>
            <div className="db-management">
                <h3 style={{ marginBottom: '20px' }}>Engine Status</h3>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: '20px' }}>
                    <div className="stat-card" style={{ borderStyle: 'dashed' }}><h4 style={{ color: '#f97316', marginBottom: '8px' }}>API Engine v2.4</h4><p style={{ color: '#64748b', fontSize: '0.85rem' }}>Status: <span style={{ color: '#10b981', fontWeight: 700 }}>RUNNING</span></p></div>
                    <div className="stat-card" style={{ borderStyle: 'dashed' }}><h4 style={{ color: '#6366f1', marginBottom: '8px' }}>Database Cluster</h4><p style={{ color: '#64748b', fontSize: '0.85rem' }}>Status: <span style={{ color: '#10b981', fontWeight: 700 }}>LIVE</span></p></div>
                </div>
            </div>
        </div>
    );

    const renderClients = () => (
        <div className="table-container">
            <table className="admin-table"><thead><tr><th>Client Name</th><th>Mobile</th><th>PAN Number</th><th>Registered At</th><th>Station</th><th>Risk</th><th>Status</th><th>Actions</th></tr></thead>
                <tbody>{data.map(u => (<tr key={u.id}>
                    <td style={{ fontWeight: '600' }}>{u.full_name || '—'}</td>
                    <td>{u.mobile_number || '—'}</td>
                    <td><span style={{ fontFamily: 'monospace', color: '#10b981', fontWeight: 'bold' }}>{u.pan_number || 'N/A'}</span></td>
                    <td>{formatDate(u.created_at)}</td>
                    <td>{u.kiosk_name || 'Direct / Online'}</td>
                    <td>
                        <span className="status-tag" style={{
                            background: u.risk_level === 'HIGH' ? '#fee2e2' : u.risk_level === 'MEDIUM' ? '#fef3c7' : '#d1fae5',
                            color: u.risk_level === 'HIGH' ? '#991b1b' : u.risk_level === 'MEDIUM' ? '#92400e' : '#065f46'
                        }}>
                            {u.risk_level || 'LOW'}
                        </span>
                    </td>
                    <td>
                        <span className={`status-tag ${u.is_blocked ? 'status-rejected' : 'status-active'}`}>
                            {u.is_blocked ? 'Blocked' : 'Active'}
                        </span>
                    </td>
                    <td>
                        <button className="btn-ghost" style={{ width: 'auto', padding: '6px 10px' }} onClick={() => openClientModal(u)}>
                            Inspect
                        </button>
                    </td>
                </tr>))}</tbody>
            </table>
        </div>
    );

    const renderClientModal = () => (
        <div className="modal-overlay" style={{ zIndex: 9999 }}>
            <div className="modal-content" style={{ maxWidth: '880px', maxHeight: '92vh', overflowY: 'auto' }}>
                <div className="modal-header-banner">
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', position: 'relative', zIndex: 1 }}>
                        <div>
                            <h2 style={{ margin: 0, color: '#fff' }}>Client Inspector</h2>
                            <p style={{ margin: '6px 0 0', color: 'rgba(255,255,255,0.7)', fontSize: '0.8rem' }}>
                                Review profile, loans, documents and apply controls
                            </p>
                        </div>
                        <button className="modal-close-btn" onClick={() => setShowClientModal(false)}>✕</button>
                    </div>
                </div>
                <div className="modal-body">
                    {clientModalWarning && (
                        <div style={{ border: '1px solid #fcd34d', background: '#fffbeb', color: '#92400e', borderRadius: '8px', padding: '8px 10px', marginBottom: '10px', fontSize: '0.8rem' }}>
                            {clientModalWarning}
                        </div>
                    )}
                    {clientLoading ? (
                        <div className="loading-overlay"><div className="spinner">Loading client profile...</div></div>
                    ) : (
                        <>
                            <div className="modal-section">
                                <p className="modal-section-title">Profile</p>
                                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0,1fr))', gap: '10px' }}>
                                    <div><strong>Name:</strong> {clientDetails?.user?.full_name || '—'}</div>
                                    <div><strong>Mobile:</strong> {clientDetails?.user?.mobile_number || '—'}</div>
                                    <div><strong>Email:</strong> {clientDetails?.user?.email || '—'}</div>
                                    <div><strong>PAN:</strong> {clientDetails?.user?.pan_number || '—'}</div>
                                    <div><strong>Kiosk:</strong> {clientDetails?.user?.kiosk_name || '—'}</div>
                                    <div><strong>Joined:</strong> {formatDate(clientDetails?.user?.created_at, true)}</div>
                                </div>
                            </div>

                            <div className="modal-section">
                                <p className="modal-section-title">Controls</p>
                                <label className="permission-checkbox-label" style={{ marginBottom: '8px' }}>
                                    <input
                                        type="checkbox"
                                        checked={clientControlDraft.is_blocked}
                                        onChange={e => setClientControlDraft(prev => ({ ...prev, is_blocked: e.target.checked }))}
                                    />
                                    Block Client Login
                                </label>
                                <div className="form-group">
                                    <label>Risk Level</label>
                                    <select className="role-select-box" value={clientControlDraft.risk_level} onChange={e => setClientControlDraft(prev => ({ ...prev, risk_level: e.target.value }))}>
                                        <option value="LOW">LOW</option>
                                        <option value="MEDIUM">MEDIUM</option>
                                        <option value="HIGH">HIGH</option>
                                    </select>
                                </div>
                                <div className="form-group" style={{ marginBottom: '10px' }}>
                                    <label>Admin Note</label>
                                    <textarea
                                        className="setup-input"
                                        rows={4}
                                        value={clientControlDraft.admin_note}
                                        onChange={e => setClientControlDraft(prev => ({ ...prev, admin_note: e.target.value }))}
                                        placeholder="Add internal risk/verification note"
                                    />
                                </div>
                                <button className="btn-primary" disabled={clientSaving} onClick={saveClientControls}>
                                    {clientSaving ? 'Saving...' : 'Save Client Controls'}
                                </button>
                            </div>

                            <div className="modal-section">
                                <p className="modal-section-title">Latest PAN Verification</p>
                                <div style={{ fontSize: '0.85rem', color: '#334155' }}>
                                    {clientDetails?.pan ? (
                                        <>
                                            <div><strong>Verified At:</strong> {formatDate(clientDetails.pan.verified_at, true)}</div>
                                            <div><strong>Aadhaar Linked:</strong> {String(clientDetails.pan.aadhaar_linked)}</div>
                                            <div><strong>PAN Email:</strong> {clientDetails.pan.email || '—'}</div>
                                        </>
                                    ) : 'No PAN verification found'}
                                </div>
                            </div>

                            <div className="modal-section">
                                <p className="modal-section-title">Loan Applications</p>
                                <div style={{ maxHeight: '160px', overflowY: 'auto' }}>
                                    {(clientDetails?.applications || []).map((app) => (
                                        <div key={app.id} style={{ padding: '8px 0', borderBottom: '1px solid #e2e8f0', fontSize: '0.82rem' }}>
                                            #{app.id} | ₹{Number(app.loan_amount || 0).toLocaleString()} | {app.application_status} | {formatDate(app.applied_at)}
                                        </div>
                                    ))}
                                    {(!clientDetails?.applications || clientDetails.applications.length === 0) && <div style={{ fontSize: '0.82rem' }}>No applications found.</div>}
                                </div>
                            </div>

                            <div className="modal-section" style={{ marginBottom: 0 }}>
                                <p className="modal-section-title">Recent Documents</p>
                                <div style={{ maxHeight: '160px', overflowY: 'auto' }}>
                                    {(clientDetails?.documents || []).map((doc) => (
                                        <div key={doc.id} style={{ padding: '8px 0', borderBottom: '1px solid #e2e8f0', fontSize: '0.82rem', display: 'flex', justifyContent: 'space-between', gap: '8px' }}>
                                            <span>{doc.document_type}</span>
                                            <a href={doc.file_path} target="_blank" rel="noreferrer">Open</a>
                                        </div>
                                    ))}
                                    {(!clientDetails?.documents || clientDetails.documents.length === 0) && <div style={{ fontSize: '0.82rem' }}>No documents found.</div>}
                                </div>
                            </div>
                        </>
                    )}
                </div>
            </div>
        </div>
    );

    const renderOtpLeads = () => (
        <div className="table-container">
            <table className="admin-table"><thead><tr><th>Mobile Number</th><th>Attempts</th><th>Last Activity</th><th>Status</th></tr></thead>
                <tbody>{data.map((l, i) => (<tr key={i}><td style={{ fontWeight: '700' }}>{l.mobile_number || '—'}</td><td>{l.otp_count || 0}</td><td>{formatDate(l.last_otp_at, true)}</td><td><span className="status-tag status-pending">Incomplete</span></td></tr>))}</tbody>
            </table>
        </div>
    );

    const renderKiosks = () => (
        <div className="table-container">
            <table className="admin-table"><thead><tr><th>Kiosk UUID</th><th>Location</th><th>City/State</th><th>Coordinates</th><th>Status</th></tr></thead>
                <tbody>{data.map(k => (<tr key={k.id}><td style={{ fontWeight: '700', color: '#10b981' }}>{k.kiosk_uuid}</td><td>{k.landmark}</td><td>{k.city}, {k.state}</td><td>{k.coordinates}</td><td><span className="status-tag status-active">Online</span></td></tr>))}</tbody>
            </table>
        </div>
    );

    const renderApplications = () => (
        <div className="table-container">
            <table className="admin-table"><thead><tr><th>ID</th><th>Client</th><th>Amount</th><th>Date</th><th>Status</th></tr></thead>
                <tbody>{data.map(app => (<tr key={app.id}><td>#{app.id ?? '—'}</td><td>{app.full_name || '—'}</td><td style={{ fontWeight: '700' }}>₹{app.loan_amount?.toLocaleString?.() || '0'}</td><td>{formatDate(app.applied_at)}</td><td><span className={`status-tag status-${(app.application_status || 'pending').toLowerCase()}`}>{app.application_status || 'PENDING'}</span></td></tr>))}</tbody>
            </table>
        </div>
    );

    const renderAuditLogs = () => (
        <div className="table-container">
            <div style={{ display: 'flex', justifyContent: 'space-between', gap: '12px', marginBottom: '12px', alignItems: 'center' }}>
                <div style={{ fontSize: '0.8rem', color: '#64748b' }}>
                    {anomalies.length ? `${anomalies.length} anomaly flag(s) detected in last 24h` : 'No anomaly flags in last 24h'}
                </div>
                <button className="btn-ghost" onClick={exportAuditCsv}>Export CSV</button>
            </div>
            {anomalies.length > 0 && (
                <div style={{ border: '1px solid #fca5a5', background: '#fef2f2', color: '#991b1b', borderRadius: '10px', padding: '10px', marginBottom: '10px' }}>
                    {anomalies.slice(0, 4).map((a, idx) => (
                        <div key={idx} style={{ fontSize: '0.78rem' }}>
                            {a.severity.toUpperCase()}: {a.performedBy} triggered {a.action} {a.count24h} times in 24h
                        </div>
                    ))}
                </div>
            )}
            <table className="admin-table">
                <thead><tr><th>#</th><th>Date & Time</th><th>Performed By</th><th>Target Account</th><th>Action</th><th>Details</th></tr></thead>
                <tbody>
                    {data.map((log, i) => (
                        <tr key={log.id}>
                            <td style={{ color: '#94a3b8' }}>#{log.id}</td>
                            <td>{formatDate(log.created_at, true)}</td>
                            <td><strong>{log.performed_by}</strong></td>
                            <td>{log.target_admin || '—'}</td>
                            <td>
                                <span className={`status-tag ${(log.action || '') === 'DELETE_ADMIN' ? 'status-rejected' :
                                    (log.action || '') === 'CREATE_ADMIN' ? 'status-active' :
                                        (log.action || '').includes('DEACTIVATE') ? 'status-pending' : 'status-pending'
                                    }`} style={{ fontSize: '0.65rem' }}>
                                    {(log.action || 'UNKNOWN').replace(/_/g, ' ')}
                                </span>
                            </td>
                            <td style={{ fontSize: '0.75rem', color: '#64748b', maxWidth: '200px', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                                {log.details && log.details !== '{}' ? log.details : '—'}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );

    const renderAdmins = () => {
        const totalActive = data.filter(a => a.is_active && !isPastDate(a.expires_at)).length;
        const totalExpired = data.filter(a => isPastDate(a.expires_at)).length;
        const totalInactive = data.filter(a => !a.is_active).length;

        return (
            <div className="admin-view-wrapper">
                <div style={{ marginBottom: '14px', display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center' }}>
                    <strong style={{ fontSize: '0.82rem' }}>{selectedAdminIds.length} selected</strong>
                    <select className="setup-input" style={{ width: '220px' }} value={bulkAction} onChange={e => setBulkAction(e.target.value)}>
                        <option value="ACTIVATE">Bulk Activate</option>
                        <option value="DEACTIVATE">Bulk Deactivate</option>
                        <option value="SET_EXPIRY">Bulk Set Expiry</option>
                        <option value="REVOKE_SESSIONS">Bulk Revoke Sessions</option>
                        <option value="GRANT_MODULE">Bulk Grant Module</option>
                        <option value="REVOKE_MODULE">Bulk Revoke Module</option>
                    </select>
                    {(bulkAction === 'GRANT_MODULE' || bulkAction === 'REVOKE_MODULE') && (
                        <select className="setup-input" style={{ width: '180px' }} value={bulkModule} onChange={e => setBulkModule(e.target.value)}>
                            <option value="clients">Clients</option>
                            <option value="applications">Loans</option>
                            <option value="kiosks">Stations</option>
                            <option value="otpLeads">OTP Leads</option>
                            <option value="auditLogs">Audit Logs</option>
                        </select>
                    )}
                    {bulkAction === 'SET_EXPIRY' && (
                        <input className="setup-input" type="date" style={{ width: '180px' }} value={bulkExpiry} onChange={e => setBulkExpiry(e.target.value)} />
                    )}
                    <button className="btn-primary" onClick={runBulkAction}>Run Bulk Action</button>
                </div>

                {/* Summary bar */}
                <div style={{ display: 'flex', gap: '16px', marginBottom: '28px', flexWrap: 'wrap', alignItems: 'center' }}>
                    <div style={{ display: 'flex', gap: '12px', flex: 1, flexWrap: 'wrap' }}>
                        <div className="ac-stat-pill" style={{ background: '#f0fdf4', border: '1px solid #bbf7d0', color: '#065f46' }}>
                            <span style={{ fontSize: '1.4rem', fontWeight: 800 }}>{totalActive}</span>
                            <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Active</span>
                        </div>
                        <div className="ac-stat-pill" style={{ background: '#fef3c7', border: '1px solid #fde68a', color: '#92400e' }}>
                            <span style={{ fontSize: '1.4rem', fontWeight: 800 }}>{totalInactive}</span>
                            <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Inactive</span>
                        </div>
                        <div className="ac-stat-pill" style={{ background: '#fef2f2', border: '1px solid #fecaca', color: '#991b1b' }}>
                            <span style={{ fontSize: '1.4rem', fontWeight: 800 }}>{totalExpired}</span>
                            <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Expired</span>
                        </div>
                        <div className="ac-stat-pill" style={{ background: '#f8fafc', border: '1px solid #e2e8f0', color: '#1e293b' }}>
                            <span style={{ fontSize: '1.4rem', fontWeight: 800 }}>{data.length}</span>
                            <span style={{ fontSize: '0.75rem', fontWeight: 600 }}>Total</span>
                        </div>
                    </div>
                    {adminRole === 'SUPER_ADMIN' && (
                        <button className="btn-primary" style={{ width: 'auto', padding: '10px 22px' }} onClick={() => setShowCreateModal(true)}>
                            ＋ Provision New Account
                        </button>
                    )}
                </div>

                {/* Admin Cards Grid */}
                <div className="ac-cards-grid">
                    {data.map(adm => {
                        let admPerms = {};
                        try { admPerms = typeof adm.permissions === 'string' ? JSON.parse(adm.permissions) : (adm.permissions || {}); } catch { admPerms = {}; }
                        const initials = getInitials(adm?.username);
                        const isExpired = isPastDate(adm.expires_at);
                        const isActive = !isExpired && adm.is_active;
                        const isProtected = adm.username === 'superadmin';

                        const modules = [
                            { key: 'clients', label: 'Clients', icon: '👥' },
                            { key: 'applications', label: 'Loans', icon: '💰' },
                            { key: 'kiosks', label: 'Stations', icon: '🏢' },
                            { key: 'otpLeads', label: 'OTP Leads', icon: '🔥' },
                        ];

                        const roleConfig = {
                            SUPER_ADMIN: { label: 'Super Admin', bg: 'linear-gradient(135deg,#0f172a,#1e3a5f)', dot: '#10b981' },
                            SUPPORT_ADMIN: { label: 'Support Admin', bg: 'linear-gradient(135deg,#4f46e5,#6366f1)', dot: '#a5b4fc' },
                            VIEW_ONLY: { label: 'View Only', bg: 'linear-gradient(135deg,#64748b,#94a3b8)', dot: '#cbd5e1' },
                        };
                        const rc = roleConfig[adm.role] || roleConfig.VIEW_ONLY;

                        return (
                            <div key={adm.id} className={`ac-card ${isExpired ? 'ac-card-expired' : ''}`}>
                                <div style={{ position: 'absolute', margin: '10px' }}>
                                    <input
                                        type="checkbox"
                                        checked={selectedAdminIds.includes(adm.id)}
                                        onChange={() => toggleAdminSelection(adm.id)}
                                    />
                                </div>
                                {/* Card Top Banner */}
                                <div className="ac-card-banner" style={{ background: rc.bg }}>
                                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                                        <div className="ac-card-avatar">{initials}</div>
                                        <div style={{ textAlign: 'right' }}>
                                            <div className={`ac-status-dot ${isExpired ? 'expired' : isActive ? 'active' : 'inactive'}`}>
                                                {isExpired ? '● EXPIRED' : isActive ? '● ACTIVE' : '○ INACTIVE'}
                                            </div>
                                            {isProtected && <div style={{ fontSize: '0.6rem', color: 'rgba(255,255,255,0.4)', marginTop: '4px' }}>🔒 PROTECTED</div>}
                                        </div>
                                    </div>
                                    <div style={{ marginTop: '14px' }}>
                                        <div style={{ fontSize: '1.05rem', fontWeight: 800, color: 'white', letterSpacing: '-0.3px' }}>{adm.username}</div>
                                        <div style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.5)', marginTop: '2px' }}>{adm.mobile_number || 'No mobile on record'}</div>
                                    </div>
                                    <div style={{ marginTop: '12px' }}>
                                        <span style={{ display: 'inline-block', background: 'rgba(255,255,255,0.12)', border: '1px solid rgba(255,255,255,0.15)', borderRadius: '20px', padding: '2px 10px', fontSize: '0.68rem', color: 'rgba(255,255,255,0.85)', fontWeight: 600, letterSpacing: '0.05em' }}>
                                            {rc.label}
                                        </span>
                                    </div>
                                </div>

                                {/* Card Body */}
                                <div className="ac-card-body">
                                    {/* Module Access */}
                                    <div style={{ marginBottom: '14px' }}>
                                        <p style={{ fontSize: '0.65rem', fontWeight: 700, color: '#94a3b8', letterSpacing: '0.08em', textTransform: 'uppercase', marginBottom: '8px' }}>Module Access</p>
                                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '6px' }}>
                                            {modules.map(m => {
                                                const hasAccess = adm.role === 'SUPER_ADMIN' || admPerms[m.key];
                                                return (
                                                    <span key={m.key} style={{
                                                        display: 'inline-flex', alignItems: 'center', gap: '4px',
                                                        padding: '3px 9px', borderRadius: '6px', fontSize: '0.72rem', fontWeight: 600,
                                                        background: hasAccess ? '#f0fdf4' : '#f8fafc',
                                                        color: hasAccess ? '#065f46' : '#94a3b8',
                                                        border: `1px solid ${hasAccess ? '#bbf7d0' : '#e2e8f0'}`
                                                    }}>
                                                        {m.icon} {m.label}
                                                    </span>
                                                );
                                            })}
                                        </div>
                                    </div>

                                    {/* Meta row */}
                                    <div style={{ display: 'flex', gap: '16px', paddingTop: '12px', borderTop: '1px solid #f1f5f9' }}>
                                        <div>
                                            <div style={{ fontSize: '0.62rem', color: '#94a3b8', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.06em' }}>Deadline</div>
                                            <div style={{ fontSize: '0.78rem', fontWeight: 600, color: isExpired ? '#ef4444' : '#1e293b', marginTop: '2px' }}>
                                                {adm.expires_at ? formatDate(adm.expires_at) : '♾ Permanent'}
                                            </div>
                                        </div>
                                        <div>
                                            <div style={{ fontSize: '0.62rem', color: '#94a3b8', textTransform: 'uppercase', fontWeight: 700, letterSpacing: '0.06em' }}>Joined</div>
                                            <div style={{ fontSize: '0.78rem', fontWeight: 600, color: '#1e293b', marginTop: '2px' }}>
                                                {formatDate(adm.created_at)}
                                            </div>
                                        </div>
                                    </div>
                                </div>

                                {/* Card Footer */}
                                {adminRole === 'SUPER_ADMIN' && (
                                    <div className="ac-card-footer">
                                        <button className="ac-edit-btn" onClick={() => openEditModal(adm)}>
                                            ✏️ Edit Account
                                        </button>
                                    </div>
                                )}
                            </div>
                        );
                    })}
                </div>


                {/* Edit Modal */}
                {showEditModal && editingAdmin && editDraft && renderEditModal()}

                {/* Create Modal */}
                {showCreateModal && (
                    <div className="modal-overlay">
                        <div className="modal-content">
                            {/* Header Banner */}
                            <div className="modal-header-banner">
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', position: 'relative', zIndex: 1 }}>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                                        <div className="modal-avatar-create">👤</div>
                                        <div>
                                            <h2 style={{ fontSize: '1.2rem', fontWeight: 800, color: 'white', margin: 0 }}>Create Admin Account</h2>
                                            <p style={{ fontSize: '0.78rem', color: 'rgba(255,255,255,0.55)', margin: '3px 0 0' }}>Provision a new administrator</p>
                                        </div>
                                    </div>
                                    <button className="modal-close-btn" onClick={() => setShowCreateModal(false)}>✕</button>
                                </div>
                            </div>

                            {/* Body */}
                            <div className="modal-body">
                                <form onSubmit={handleCreateAdmin}>
                                    <p className="modal-section-title">Account Credentials</p>
                                    <div className="form-group">
                                        <label>Username</label>
                                        <input className="setup-input" placeholder="e.g. john_doe" value={newAdmin.username} onChange={e => setNewAdmin({ ...newAdmin, username: e.target.value })} required />
                                    </div>
                                    <div className="form-group">
                                        <label>Temporary Password</label>
                                        <input className="setup-input" type="password" placeholder="Minimum 6 characters" value={newAdmin.password} onChange={e => setNewAdmin({ ...newAdmin, password: e.target.value })} required />
                                    </div>
                                    <div className="form-group">
                                        <label>Administrative Mobile</label>
                                        <input className="setup-input" placeholder="10-digit mobile number" value={newAdmin.mobile} onChange={e => setNewAdmin({ ...newAdmin, mobile: e.target.value })} required />
                                    </div>

                                    <p className="modal-section-title" style={{ marginTop: '20px' }}>Access Level</p>
                                    <div className="form-group">
                                        <label>Primary Role</label>
                                        <select className="role-select-box" value={newAdmin.role} onChange={e => setNewAdmin({ ...newAdmin, role: e.target.value })}>
                                            <option value="SUPER_ADMIN">🛡️ Super Admin — Full Access</option>
                                            <option value="SUPPORT_ADMIN">👷 Support Admin — Limited Access</option>
                                            <option value="VIEW_ONLY">👁️ View Only — Read Only</option>
                                        </select>
                                    </div>
                                    <div className="form-group">
                                        <label>Account Expiry Date <span style={{ color: '#94a3b8', fontWeight: 400 }}>(optional)</span></label>
                                        <input className="setup-input" type="date" value={newAdmin.expires_at} onChange={e => setNewAdmin({ ...newAdmin, expires_at: e.target.value })} />
                                        <p style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '5px' }}>Leave blank for permanent access.</p>
                                    </div>

                                    <div style={{ display: 'flex', gap: '10px', marginTop: '8px' }}>
                                        <button type="submit" className="btn-primary">✦ Create Account</button>
                                        <button type="button" className="btn-ghost" onClick={() => setShowCreateModal(false)}>Cancel</button>
                                    </div>
                                </form>
                            </div>
                        </div>
                    </div>
                )}
            </div>
        );
    };

    const renderHealth = () => (
        <div>
            <div className="stats-grid">
                <div className="stat-card"><span className="stat-label">API Latency</span><div className="stat-value">{observability?.apiLatencyMs ?? 0}ms</div></div>
                <div className="stat-card"><span className="stat-label">DB Health</span><div className="stat-value">{observability?.dbHealth || 'unknown'}</div></div>
                <div className="stat-card"><span className="stat-label">Error Rate</span><div className="stat-value">{observability?.errorRatePct ?? 0}%</div></div>
                <div className="stat-card"><span className="stat-label">SMS Provider</span><div className="stat-value">{observability?.smsProvider?.status || 'unknown'}</div></div>
            </div>
            <div className="table-container" style={{ marginTop: '14px' }}>
                <h3 style={{ marginBottom: '10px' }}>Last Failed Jobs</h3>
                <table className="admin-table">
                    <thead><tr><th>ID</th><th>Action</th><th>Details</th><th>At</th></tr></thead>
                    <tbody>
                        {(observability?.lastFailedJobs || []).map((j) => (
                            <tr key={j.id}><td>{j.id}</td><td>{j.action}</td><td>{j.details || '—'}</td><td>{formatDate(j.created_at, true)}</td></tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );

    const renderReports = () => (
        <div>
            <div style={{ display: 'flex', gap: '10px', marginBottom: '12px', alignItems: 'center' }}>
                <select className="setup-input" style={{ width: '180px' }} value={reportRangeDays} onChange={e => setReportRangeDays(Number(e.target.value))}>
                    <option value={7}>Last 7 days</option>
                    <option value={30}>Last 30 days</option>
                    <option value={60}>Last 60 days</option>
                    <option value={90}>Last 90 days</option>
                </select>
                <button className="btn-ghost" onClick={() => exportReportCsv('applications')}>Export Applications CSV</button>
                <button className="btn-ghost" onClick={() => exportReportCsv('otp-dropoff')}>Export OTP Dropoff CSV</button>
                <button className="btn-ghost" onClick={() => exportReportCsv('kiosk')}>Export Kiosk CSV</button>
                <button className="btn-ghost" onClick={() => exportReportCsv('admin-activity')}>Export Admin Activity CSV</button>
            </div>
            <div className="stats-grid">
                <div className="stat-card"><span className="stat-label">Applications (points)</span><div className="stat-value">{reports?.applicationSeries?.length || 0}</div></div>
                <div className="stat-card"><span className="stat-label">OTP Dropoff (points)</span><div className="stat-value">{reports?.otpDropoffSeries?.length || 0}</div></div>
                <div className="stat-card"><span className="stat-label">Top Kiosks</span><div className="stat-value">{reports?.kioskPerformance?.length || 0}</div></div>
                <div className="stat-card"><span className="stat-label">Admin Activity Rows</span><div className="stat-value">{reports?.adminActivity?.length || 0}</div></div>
            </div>
            <div className="table-container" style={{ marginTop: '14px' }}>
                <h3 style={{ marginBottom: '10px' }}>Kiosk Performance</h3>
                <table className="admin-table">
                    <thead><tr><th>Kiosk</th><th>City</th><th>Applications</th><th>Total Amount</th></tr></thead>
                    <tbody>
                        {(reports?.kioskPerformance || []).map((k, idx) => (
                            <tr key={idx}>
                                <td>{k.kiosk_uuid || '—'}</td>
                                <td>{k.city || '—'}</td>
                                <td>{k.applications || 0}</td>
                                <td>₹{Number(k.total_amount || 0).toLocaleString()}</td>
                            </tr>
                        ))}
                    </tbody>
                </table>
            </div>
        </div>
    );

    const renderEditModal = () => {
        const adm = editingAdmin;
        const initials = getInitials(adm?.username);
        const isExpired = isPastDate(adm.expires_at);
        const isProtected = adm.username === 'superadmin';
        const statusColor = isExpired ? '#ef4444' : adm.is_active ? '#10b981' : '#f59e0b';
        const statusLabel = isExpired ? '● EXPIRED' : adm.is_active ? '● ACTIVE' : '○ INACTIVE';

        return (
            <div className="modal-overlay">
                <div className="modal-content" style={{ maxHeight: '92vh', overflowY: 'auto' }}>

                    {/* Dark Header Banner */}
                    <div className="modal-header-banner">
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', position: 'relative', zIndex: 1 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '14px' }}>
                                <div className="modal-avatar">{initials}</div>
                                <div>
                                    <h2 style={{ fontSize: '1.2rem', fontWeight: 800, color: 'white', margin: '0 0 4px' }}>{adm.username}</h2>
                                    <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
                                        <span style={{ fontSize: '0.7rem', fontWeight: 700, color: statusColor, background: 'rgba(0,0,0,0.3)', padding: '2px 8px', borderRadius: '20px' }}>{statusLabel}</span>
                                        <span style={{ fontSize: '0.7rem', color: 'rgba(255,255,255,0.4)' }}>ID #{adm.id}</span>
                                    </div>
                                </div>
                            </div>
                            <button className="modal-close-btn" onClick={() => { setShowEditModal(false); setPendingAction(null); }}>✕</button>
                        </div>
                        {/* meta row */}
                        <div style={{ display: 'flex', gap: '20px', marginTop: '18px', position: 'relative', zIndex: 1 }}>
                            <div style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.5)' }}>Role <span style={{ color: '#10b981', fontWeight: 700 }}>{(adm.role || 'VIEW_ONLY').replace(/_/g, ' ')}</span></div>
                            <div style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.5)' }}>Mobile <span style={{ color: 'rgba(255,255,255,0.7)', fontWeight: 600 }}>{adm.mobile_number || '—'}</span></div>
                            <div style={{ fontSize: '0.72rem', color: 'rgba(255,255,255,0.5)' }}>Joined <span style={{ color: 'rgba(255,255,255,0.7)', fontWeight: 600 }}>{formatDate(adm.created_at)}</span></div>
                        </div>
                    </div>

                    <div className="modal-body">

                        {/* Section 1: Profile Settings */}
                        <div className="modal-section">
                            <p className="modal-section-title">Profile Settings</p>

                            <div className="form-group">
                                <label>Account Role</label>
                                <select className="role-select-box" value={editDraft.role} disabled={isProtected}
                                    onChange={e => setEditDraft(d => ({ ...d, role: e.target.value }))}>
                                    <option value="SUPER_ADMIN">🛡️ Super Admin — Full Access</option>
                                    <option value="SUPPORT_ADMIN">👷 Support Admin — Limited Access</option>
                                    <option value="VIEW_ONLY">👁️ View Only — Read Only</option>
                                </select>
                            </div>

                            <div style={{ marginBottom: '14px' }}>
                                <label style={{ display: 'block', fontSize: '0.8rem', fontWeight: 600, color: '#475569', marginBottom: '8px' }}>Module Access Control</label>
                                <div className="permissions-tag-group">
                                    {[{ key: 'clients', label: '👥 Clients' }, { key: 'applications', label: '💰 Loans' }, { key: 'kiosks', label: '🏢 Stations' }, { key: 'otpLeads', label: '🔥 OTP Leads' }].map(m => (
                                        <label key={m.key} className="permission-checkbox-label">
                                            <input type="checkbox"
                                                checked={editDraft.role === 'SUPER_ADMIN' ? true : (editDraft.permissions[m.key] === true)}
                                                disabled={editDraft.role === 'SUPER_ADMIN' || isProtected}
                                                onChange={e => setEditDraft(d => ({ ...d, permissions: { ...d.permissions, [m.key]: e.target.checked } }))}
                                            /> {m.label}
                                        </label>
                                    ))}
                                </div>
                            </div>

                            <div className="form-group" style={{ marginBottom: '16px' }}>
                                <label>Account Expiry Date <span style={{ color: '#94a3b8', fontWeight: 400 }}>(optional)</span></label>
                                <input type="date" className="setup-input" value={editDraft.expires_at} disabled={isProtected}
                                    onChange={e => setEditDraft(d => ({ ...d, expires_at: e.target.value }))}
                                />
                                <p style={{ fontSize: '0.72rem', color: '#94a3b8', marginTop: '4px' }}>Leave empty for permanent access. Expired accounts are blocked at login.</p>
                            </div>

                            <button className={`btn-primary ${saveSuccess ? 'success' : ''}`}
                                onClick={handleSaveProfile} disabled={isSaving || isProtected}>
                                {isSaving ? '⏳ Saving...' : saveSuccess ? '✅ Changes Saved!' : '💾 Save Profile Changes'}
                            </button>
                        </div>

                        {/* Section 2: Governance */}
                        <div className="modal-section" style={{ marginBottom: 0 }}>
                            <p className="modal-section-title">Governance & Security</p>
                            <div className="form-group" style={{ marginBottom: '12px' }}>
                                <label>Second Approver Username</label>
                                <input
                                    className="setup-input"
                                    placeholder="Enter second approver username"
                                    value={approvalForm.secondApprover}
                                    onChange={e => setApprovalForm(prev => ({ ...prev, secondApprover: e.target.value }))}
                                />
                            </div>
                            <div className="form-group" style={{ marginBottom: '14px' }}>
                                <label>Approval OTP</label>
                                <div style={{ display: 'flex', gap: '8px' }}>
                                    <input
                                        className="setup-input"
                                        placeholder="6-digit approval OTP"
                                        value={approvalForm.approvalCode}
                                        onChange={e => setApprovalForm(prev => ({ ...prev, approvalCode: e.target.value }))}
                                    />
                                    <button className="btn-ghost" onClick={() => requestApprovalOtp('ROLE_ESCALATION', adm.id)} type="button">
                                        Request OTP
                                    </button>
                                </div>
                            </div>

                            {/* Toggle Status */}
                            {pendingAction?.type === 'toggle' ? (
                                <div className={`confirm-box ${adm.is_active ? 'confirm-box-red' : 'confirm-box-green'}`}>
                                    <p style={{ fontWeight: 700, fontSize: '0.9rem', color: '#1e293b', marginBottom: '6px' }}>
                                        {adm.is_active ? '⚠️ Confirm Deactivation' : '✅ Confirm Activation'}
                                    </p>
                                    <p style={{ fontSize: '0.8rem', color: '#64748b', marginBottom: '12px' }}>
                                        {adm.is_active
                                            ? `${adm.username} will be instantly blocked from logging in.`
                                            : `${adm.username} will be allowed to log in again.`}
                                    </p>
                                    <div style={{ display: 'flex', gap: '8px' }}>
                                        <button onClick={confirmToggleStatus} className={adm.is_active ? 'btn-danger' : 'btn-primary'} style={{ flex: 1 }}>
                                            Yes, {adm.is_active ? 'Deactivate' : 'Activate'}
                                        </button>
                                        <button onClick={() => setPendingAction(null)} className="btn-ghost" style={{ flex: 1 }}>Cancel</button>
                                    </div>
                                </div>
                            ) : (
                                <button className="btn-ghost" disabled={isProtected} style={{ marginBottom: '10px', color: adm.is_active ? '#dc2626' : '#059669', borderColor: adm.is_active ? '#fca5a5' : '#86efac', background: adm.is_active ? '#fef2f2' : '#f0fdf4' }}
                                    onClick={() => setPendingAction({ type: 'toggle' })}>
                                    {adm.is_active ? '⏸ Deactivate Account' : '▶️ Activate Account'}
                                </button>
                            )}

                            {/* Reset Password */}
                            {pendingAction?.type === 'reset' ? (
                                <div className="confirm-box confirm-box-yellow">
                                    <p style={{ fontWeight: 700, fontSize: '0.9rem', color: '#1e293b', marginBottom: '8px' }}>🔑 Reset Password for {adm.username}</p>
                                    <input type="password" className="setup-input" placeholder="New password (min 4 characters)"
                                        value={newPassword} onChange={e => setNewPassword(e.target.value)}
                                        style={{ marginBottom: '10px' }} />
                                    <div style={{ display: 'flex', gap: '8px' }}>
                                        <button onClick={confirmResetPassword} className="btn-warn" style={{ flex: 1 }}>Update Password</button>
                                        <button onClick={() => { setPendingAction(null); setNewPassword(''); }} className="btn-ghost" style={{ flex: 1 }}>Cancel</button>
                                    </div>
                                </div>
                            ) : (
                                <button className="btn-ghost" style={{ marginBottom: '10px' }}
                                    onClick={() => setPendingAction({ type: 'reset' })}>
                                    🔑 Reset Password
                                </button>
                            )}

                            <button className="btn-danger" disabled={isProtected} onClick={() => initiateDelete(adm)}>
                                🗑️ Delete Account Permanently
                            </button>

                            {isProtected && (
                                <p style={{ fontSize: '0.72rem', color: '#94a3b8', textAlign: 'center', marginTop: '10px' }}>🔒 This is a protected root account and cannot be modified.</p>
                            )}
                        </div>
                    </div>
                </div>
            </div>
        );
    };

    // Custom Delete Confirmation Popup
    const renderDeleteConfirmModal = () => (
        <div className="modal-overlay" style={{ zIndex: 9999 }}>
            <div className="modal-content" style={{ maxWidth: '460px', textAlign: 'center' }}>
                <div style={{ fontSize: '3rem', marginBottom: '16px' }}>🗑️</div>
                <h2 style={{ fontSize: '1.4rem', fontWeight: 800, color: '#1e293b', marginBottom: '8px' }}>Delete Admin Account?</h2>
                <p style={{ color: '#64748b', marginBottom: '8px' }}>
                    You are about to permanently delete the account for <strong>"{deleteTarget?.username}"</strong>.
                </p>
                <div style={{ background: '#fef2f2', border: '1px solid #fca5a5', borderRadius: '10px', padding: '14px', marginBottom: '24px', textAlign: 'left' }}>
                    <p style={{ fontWeight: 700, color: '#ef4444', marginBottom: '6px' }}>⚠️ This action is irreversible.</p>
                    <ul style={{ color: '#64748b', fontSize: '0.85rem', paddingLeft: '18px', margin: 0 }}>
                        <li>The account and all login access will be permanently removed.</li>
                        <li>This action will be recorded in the Audit Log.</li>
                        <li>Any active sessions for this user will be invalidated.</li>
                    </ul>
                </div>
                <div style={{ marginBottom: '12px', textAlign: 'left' }}>
                    <label style={{ fontSize: '0.8rem', fontWeight: 700 }}>Second Approver</label>
                    <input className="setup-input" placeholder="username" value={approvalForm.secondApprover} onChange={e => setApprovalForm(prev => ({ ...prev, secondApprover: e.target.value }))} />
                </div>
                <div style={{ marginBottom: '16px', textAlign: 'left' }}>
                    <label style={{ fontSize: '0.8rem', fontWeight: 700 }}>Approval OTP</label>
                    <div style={{ display: 'flex', gap: '8px' }}>
                        <input className="setup-input" placeholder="Enter OTP" value={approvalForm.approvalCode} onChange={e => setApprovalForm(prev => ({ ...prev, approvalCode: e.target.value }))} />
                        <button className="btn-ghost" type="button" onClick={() => requestApprovalOtp('DELETE_ADMIN', deleteTarget?.id)}>
                            Request OTP
                        </button>
                    </div>
                </div>
                <div style={{ display: 'flex', gap: '12px' }}>
                    <button onClick={() => { setShowDeleteConfirm(false); setDeleteTarget(null); }} className="setup-btn"
                        style={{ flex: 1, justifyContent: 'center', padding: '12px', background: '#f8fafc', color: '#64748b', border: '1px solid #e2e8f0', fontSize: '0.9rem' }}>
                        Cancel — Keep Account
                    </button>
                    <button onClick={confirmDelete} className="setup-btn"
                        style={{ flex: 1, justifyContent: 'center', padding: '12px', background: '#ef4444', color: '#fff', border: 'none', fontSize: '0.9rem', fontWeight: 800 }}>
                        Yes, Delete Permanently
                    </button>
                </div>
            </div>
        </div>
    );

    return (
        <div className={`admin-layout ${isSidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
            {/* Delete Confirm overlay (highest z-index) */}
            {showDeleteConfirm && deleteTarget && renderDeleteConfirmModal()}
            {showClientModal && renderClientModal()}

            <div className="admin-sidebar">
                <button className="sidebar-toggle" onClick={() => setIsSidebarCollapsed(!isSidebarCollapsed)}>{isSidebarCollapsed ? '→' : '←'}</button>
                <div className="admin-logo">
                    <div className="logo-icon">R</div>
                    {!isSidebarCollapsed && (<div style={{ display: 'flex', flexDirection: 'column' }}><span className="logo-text">REACHER</span><span style={{ fontSize: '0.65rem', color: '#10b981', fontWeight: 800, letterSpacing: '0.05em' }}>{adminRole?.replace(/_/g, ' ')}</span></div>)}
                </div>

                <div className={`nav-item ${activeTab === 'overview' ? 'active' : ''}`} onClick={() => setActiveTab('overview')} title="Overview">📊 {!isSidebarCollapsed && 'Overview'}</div>
                <div className={`nav-item ${activeTab === 'health' ? 'active' : ''}`} onClick={() => setActiveTab('health')} title="Health">🩺 {!isSidebarCollapsed && 'Health'}</div>
                <div className={`nav-item ${activeTab === 'reports' ? 'active' : ''}`} onClick={() => setActiveTab('reports')} title="Reports">📈 {!isSidebarCollapsed && 'Reports'}</div>
                {hasPermission('clients') && <div className={`nav-item ${activeTab === 'clients' ? 'active' : ''}`} onClick={() => setActiveTab('clients')} title="Clients">👥 {!isSidebarCollapsed && 'Clients'}</div>}
                {hasPermission('applications') && <div className={`nav-item ${activeTab === 'applications' ? 'active' : ''}`} onClick={() => setActiveTab('applications')} title="Loans">💰 {!isSidebarCollapsed && 'Loans'}</div>}
                {hasPermission('kiosks') && <div className={`nav-item ${activeTab === 'kiosks' ? 'active' : ''}`} onClick={() => setActiveTab('kiosks')} title="Stations">🏢 {!isSidebarCollapsed && 'Stations'}</div>}
                {hasPermission('otpLeads') && <div className={`nav-item ${activeTab === 'otpLeads' ? 'active' : ''}`} onClick={() => setActiveTab('otpLeads')} title="OTP Leads">🔥 {!isSidebarCollapsed && 'OTP Leads'}</div>}

                {adminRole === 'SUPER_ADMIN' && (
                    <div style={{ marginTop: '20px', borderTop: '1px solid #f1f5f9', paddingTop: '20px' }}>
                        <div className={`nav-item ${activeTab === 'admins' ? 'active' : ''}`} onClick={() => setActiveTab('admins')} title="Admin Controls">🔐 {!isSidebarCollapsed && 'Admin Controls'}</div>
                        <div className={`nav-item ${activeTab === 'auditLogs' ? 'active' : ''}`} onClick={() => setActiveTab('auditLogs')} title="Audit Log">📋 {!isSidebarCollapsed && 'Audit Log'}</div>
                    </div>
                )}

                {!isSidebarCollapsed && (
                    <div style={{ marginTop: 'auto', padding: '16px', background: '#f8fafc', borderRadius: '12px', textAlign: 'center' }}>
                        <div style={{ fontSize: '0.75rem', color: '#64748b' }}>Operator</div>
                        <div style={{ fontWeight: 700, fontSize: '0.9rem' }}>{adminUser}</div>
                        <button onClick={handleLogout} style={{ marginTop: '8px', border: 'none', background: 'none', color: '#ef4444', fontSize: '0.75rem', fontWeight: 600, cursor: 'pointer' }}>Logout</button>
                    </div>
                )}
            </div>

            <div className="admin-content">
                <div className="admin-header">
                    <div className="header-text">
                        <h1>{activeTab === 'otpLeads' ? 'OTP Leads' : activeTab === 'admins' ? 'Admin Controls' : activeTab === 'auditLogs' ? 'Audit Log' : activeTab.charAt(0).toUpperCase() + activeTab.slice(1)}</h1>
                        <p>Real-time node monitoring & governance</p>
                    </div>
                    <button className="setup-btn header-refresh-btn" onClick={() => fetchTabData(activeTab)}>Refresh</button>
                </div>
                {loadError && (
                    <div style={{ marginBottom: '12px', border: '1px solid #fca5a5', background: '#fef2f2', color: '#991b1b', borderRadius: '8px', padding: '10px 12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span>{partialData ? `Partial data shown: ${loadError}` : loadError}</span>
                        <button className="btn-ghost" onClick={() => fetchTabData(activeTab)}>Retry</button>
                    </div>
                )}
                {!['overview', 'health', 'reports'].includes(activeTab) && (
                    <div style={{ display: 'flex', gap: '8px', marginBottom: '12px', flexWrap: 'wrap' }}>
                        <input
                            className="setup-input"
                            style={{ width: '260px' }}
                            placeholder="Search records"
                            value={tableQuery.search}
                            onChange={e => setTableQuery(prev => ({ ...prev, page: 1, search: e.target.value }))}
                        />
                        <select className="setup-input" style={{ width: '180px' }} value={tableQuery.sortDir} onChange={e => setTableQuery(prev => ({ ...prev, sortDir: e.target.value }))}>
                            <option value="DESC">Sort: Newest</option>
                            <option value="ASC">Sort: Oldest</option>
                        </select>
                        <select className="setup-input" style={{ width: '140px' }} value={tableQuery.pageSize} onChange={e => setTableQuery(prev => ({ ...prev, page: 1, pageSize: Number(e.target.value) }))}>
                            <option value={10}>10 / page</option>
                            <option value={20}>20 / page</option>
                            <option value={50}>50 / page</option>
                            <option value={100}>100 / page</option>
                        </select>
                    </div>
                )}

                {loading ? (
                    <div className="loading-overlay">
                        <div className="spinner">Fetching node records...</div>
                        <div style={{ marginTop: '12px', display: 'grid', gridTemplateColumns: 'repeat(auto-fit,minmax(180px,1fr))', gap: '8px', width: '100%' }}>
                            {[...Array(4)].map((_, idx) => <div key={idx} style={{ height: '44px', borderRadius: '8px', background: '#e2e8f0', opacity: 0.7 }} />)}
                        </div>
                    </div>
                ) : (
                    <>
                        {activeTab === 'overview' && renderOverview()}
                        {activeTab === 'health' && renderHealth()}
                        {activeTab === 'reports' && renderReports()}
                        {activeTab === 'clients' && renderClients()}
                        {activeTab === 'kiosks' && renderKiosks()}
                        {activeTab === 'applications' && renderApplications()}
                        {activeTab === 'admins' && renderAdmins()}
                        {activeTab === 'otpLeads' && renderOtpLeads()}
                        {activeTab === 'auditLogs' && renderAuditLogs()}
                        {!['overview', 'health', 'reports'].includes(activeTab) && (
                            <div style={{ marginTop: '12px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                                <span style={{ fontSize: '0.82rem', color: '#64748b' }}>
                                    Page {pagination.page} of {pagination.totalPages} ({pagination.total} total)
                                </span>
                                <div style={{ display: 'flex', gap: '8px' }}>
                                    <button className="btn-ghost" disabled={pagination.page <= 1} onClick={() => setTableQuery(prev => ({ ...prev, page: Math.max(1, prev.page - 1) }))}>Prev</button>
                                    <button className="btn-ghost" disabled={pagination.page >= pagination.totalPages} onClick={() => setTableQuery(prev => ({ ...prev, page: prev.page + 1 }))}>Next</button>
                                </div>
                            </div>
                        )}
                    </>
                )}
            </div>
        </div>
    );
};

export default AdminDashboard;
