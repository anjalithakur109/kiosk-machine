import React, { useState, useEffect, useRef } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';
import {
    getKioskRuntimeConfig,
    launchPayuInKioskWrapper,
    requestKioskAdminExit,
    subscribeToKioskSystemEvents
} from './kioskBridge';
import { useLanguage } from './languageContext';

const getCreditScoreMeta = (score) => {
    const numericScore = Number(score);

    if (!Number.isFinite(numericScore) || numericScore <= 0) {
        return {
            value: '--',
            label: 'Bureau score unavailable',
            color: '#94a3b8'
        };
    }

    if (numericScore >= 750) {
        return { value: numericScore, label: 'Excellent', color: '#10b981' };
    }

    if (numericScore >= 700) {
        return { value: numericScore, label: 'Good', color: '#16a34a' };
    }

    if (numericScore >= 650) {
        return { value: numericScore, label: 'Fair', color: '#f59e0b' };
    }

    return { value: numericScore, label: 'Needs improvement', color: '#ef4444' };
};

const UiIcon = ({ name, size = 22, stroke = 'currentColor' }) => {
    const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg',
        stroke,
        strokeWidth: '1.9',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false'
    };

    switch (name) {
        case 'home':
            return <svg {...common}><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V21h14V9.5" /><path d="M9.5 21v-6h5v6" /></svg>;
        case 'loans':
            return <svg {...common}><rect x="3" y="6" width="18" height="12" rx="2.5" /><path d="M3 10.5h18" /><path d="M7 14h4" /></svg>;
        case 'payments':
            return <svg {...common}><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="M3 10h18" /><path d="M16.5 15h1" /></svg>;
        case 'profile':
            return <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M5 20c.8-3.3 3.6-5 7-5s6.2 1.7 7 5" /></svg>;
        case 'settings':
            return <svg {...common}><circle cx="12" cy="12" r="3.3" /><path d="M19.4 15a1.8 1.8 0 0 0 .36 2l.05.05a2 2 0 1 1-2.83 2.83l-.05-.05a1.8 1.8 0 0 0-2-.36 1.8 1.8 0 0 0-1.1 1.64V21a2 2 0 0 1-4 0v-.07a1.8 1.8 0 0 0-1.1-1.64 1.8 1.8 0 0 0-2 .36l-.05.05a2 2 0 0 1-2.83-2.83l.05-.05a1.8 1.8 0 0 0 .36-2 1.8 1.8 0 0 0-1.64-1.1H3a2 2 0 0 1 0-4h.07a1.8 1.8 0 0 0 1.64-1.1 1.8 1.8 0 0 0-.36-2l-.05-.05A2 2 0 1 1 7.13 3.7l.05.05a1.8 1.8 0 0 0 2 .36A1.8 1.8 0 0 0 10.28 2.5V2a2 2 0 0 1 4 0v.07a1.8 1.8 0 0 0 1.1 1.64 1.8 1.8 0 0 0 2-.36l.05-.05a2 2 0 1 1 2.83 2.83l-.05.05a1.8 1.8 0 0 0-.36 2A1.8 1.8 0 0 0 21.5 10.28H22a2 2 0 0 1 0 4h-.07a1.8 1.8 0 0 0-1.64 1.1Z" /></svg>;
        case 'logout':
            return <svg {...common}><path d="M14 16 19 12 14 8" /><path d="M19 12H9" /><path d="M11 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" /></svg>;
        case 'pay':
            return <svg {...common}><rect x="3" y="6" width="18" height="12" rx="2.5" /><path d="M3 10.5h18" /><path d="M7.2 15h3.6" /></svg>;
        case 'statement':
            return <svg {...common}><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z" /><path d="M14 2v5h5" /><path d="M9 13h6" /><path d="M9 17h6" /></svg>;
        case 'support':
            return <svg {...common}><path d="M4 13a8 8 0 1 1 16 0" /><rect x="3" y="13" width="4" height="6" rx="2" /><rect x="17" y="13" width="4" height="6" rx="2" /><path d="M7 19v1a2 2 0 0 0 2 2h2" /></svg>;
        default:
            return null;
    }
};

const PAYU_POPUP_NAME = 'payuHostedCheckout';

const getAadhaarDisplayValue = (maskedUid, aadhaarLast4) => {
    const safeMaskedUid = String(maskedUid || '').trim();
    if (safeMaskedUid) return safeMaskedUid;

    const safeAadhaarLast4 = String(aadhaarLast4 || '').replace(/\D/g, '').slice(-4);
    return safeAadhaarLast4 ? `XXXX XXXX ${safeAadhaarLast4}` : '--';
};

const preserveFirstProfilePic = (nextUser) => {
    const existingUser = JSON.parse(localStorage.getItem('user') || '{}');
    const existingProfilePic = String(existingUser.profile_pic_url || '').trim();
    const nextProfilePic = String(nextUser?.profile_pic_url || '').trim();

    if (existingProfilePic && existingProfilePic !== nextProfilePic) {
        return { ...nextUser, profile_pic_url: existingProfilePic };
    }

    return nextUser;
};

function Dashboard() {
    const navigate = useNavigate();
    const { language } = useLanguage();
    const isHindi = language === 'hi';
    const payuPopupRef = useRef(null);
    const [confetti, setConfetti] = useState([]);
    const [user, setUser] = useState(() => {
        const storedUser = JSON.parse(localStorage.getItem('user') || '{}');
        return {
            id: storedUser.id || null,
            name: storedUser.full_name || 'User',
            mobile: storedUser.mobile_number || '--',
            loanTarget: Number(storedUser.loan_target) || 50000,
            profilePic: storedUser.profile_pic_url || null,
            panNumber: storedUser.pan_number || '--',
            joinedAt: storedUser.created_at || null,
            aadhaarLast4: storedUser.aadhaar_last4 || null,
            aadhaarMaskedUid: storedUser.aadhaar_verification?.maskedUid || storedUser.aadhaarMaskedUid || null,
            panAddress: storedUser.pan_address || null,
            cibilScore: storedUser.cibil_score ?? null
        };
    });

    // Fetch fresh user data on mount to ensure profile pic etc. are up to date
    useEffect(() => {
        const fetchUserData = async () => {
            if (!user.mobile || user.mobile === '--') return;
            try {
                const baseUrl = getApiBaseUrl();
                const response = await fetch(`${baseUrl}/api/user-data?mobile=${user.mobile}`);
                if (response.ok) {
                    const data = await response.json();
                    if (data.user) {
                        const mergedUser = preserveFirstProfilePic(data.user);
                        setUser(prev => ({
                            ...prev,
                            name: mergedUser.full_name,
                            profilePic: mergedUser.profile_pic_url,
                            panNumber: mergedUser.pan_number || '--',
                            joinedAt: mergedUser.created_at || null,
                            loanTarget: Number(mergedUser.loan_target) || prev.loanTarget,
                            aadhaarLast4: mergedUser.aadhaar_last4 || null,
                            aadhaarMaskedUid: mergedUser.aadhaar_verification?.maskedUid || mergedUser.aadhaarMaskedUid || prev.aadhaarMaskedUid || null,
                            panAddress: mergedUser.pan_address || null,
                            cibilScore: mergedUser.cibil_score ?? null
                        }));
                        // Update local storage too
                        localStorage.setItem('user', JSON.stringify(mergedUser));
                    }
                }
            } catch (err) {
                console.error("Failed to fetch fresh user data:", err);
            }
        };
        fetchUserData();
    }, [user.mobile]);

    const [activeTab, setActiveTab] = useState('dashboard');
    const [showCongrats, setShowCongrats] = useState(true);
    const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
    const [kioskRuntime, setKioskRuntime] = useState({
        isElectron: false,
        adminExitConfigured: false
    });
    const [repaymentState, setRepaymentState] = useState({
        loading: false,
        initiating: '',
        loans: [],
        error: ''
    });
    const creditScoreMetaBase = getCreditScoreMeta(user.cibilScore);
    const creditScoreMeta = {
        ...creditScoreMetaBase,
        label: isHindi
            ? ({
                'Bureau score unavailable': 'ब्यूरो स्कोर उपलब्ध नहीं',
                Excellent: 'उत्कृष्ट',
                Good: 'अच्छा',
                Fair: 'सामान्य',
                'Needs improvement': 'सुधार आवश्यक'
            }[creditScoreMetaBase.label] || creditScoreMetaBase.label)
            : creditScoreMetaBase.label
    };
    const activeLoanCount = repaymentState.loans.filter((loan) => Number(loan.dueAmount || 0) > 0).length;

    useEffect(() => {
        const fetchRepayments = async () => {
            if (!user.id && (!user.mobile || user.mobile === '--')) return;
            setRepaymentState((prev) => ({ ...prev, loading: true, error: '' }));
            try {
                const baseUrl = getApiBaseUrl();
                const query = new URLSearchParams();
                if (user.id) query.set('userId', String(user.id));
                if (user.mobile && user.mobile !== '--') query.set('mobile', user.mobile);
                const response = await fetch(`${baseUrl}/api/repayments?${query.toString()}`);
                const data = await response.json();
                if (!response.ok || !data.success) {
                    throw new Error(data.message || 'Failed to load repayment data');
                }
                setRepaymentState((prev) => ({
                    ...prev,
                    loading: false,
                    loans: Array.isArray(data.loans) ? data.loans : [],
                    error: ''
                }));
            } catch (error) {
                console.error('Failed to fetch repayment data:', error);
                setRepaymentState((prev) => ({
                    ...prev,
                    loading: false,
                    loans: [],
                    error: error.message || 'Unable to load repayment data'
                }));
            }
        };
        fetchRepayments();
    }, [user.id, user.mobile]);

    useEffect(() => {
        let active = true;

        const loadKioskRuntime = async () => {
            const config = await getKioskRuntimeConfig();
            if (!active) return;
            setKioskRuntime({
                isElectron: Boolean(config?.isElectron),
                adminExitConfigured: Boolean(config?.adminExitConfigured)
            });
        };

        loadKioskRuntime();
        const unsubscribe = subscribeToKioskSystemEvents((event) => {
            if (event?.type === 'admin-exit-enabled') {
                setKioskRuntime((prev) => ({ ...prev, adminExitConfigured: true }));
            }
        });

        return () => {
            active = false;
            unsubscribe();
        };
    }, []);

    // Generate confetti particles
    useEffect(() => {

        if (showCongrats) {
            const colors = ['#f59e0b', '#fb923c', '#ef4444', '#ec4899', '#f43f5e', '#8b5cf6'];
            const pieces = Array.from({ length: 50 }).map((_, i) => ({
                id: i,
                left: Math.random() * 100,
                delay: Math.random() * 3,
                duration: 2 + Math.random() * 3,
                color: colors[Math.floor(Math.random() * colors.length)],
                rotate: Math.random() * 360
            }));
            setConfetti(pieces);

            // Auto hide confetti after 6 seconds to save performance
            const timer = setTimeout(() => setConfetti([]), 8000);
            return () => clearTimeout(timer);
        }
    }, [showCongrats]);

    const handleApplyLoan = () => {
        navigate('/apply-loan', { state: { requestedAmount: user.loanTarget } });
    };

    const confirmLogout = () => {
        localStorage.removeItem('user');
        localStorage.removeItem('token');
        sessionStorage.clear();
        navigate('/login', { replace: true });
    };

    const handleLogout = () => {
        setShowLogoutConfirm(true);
    };

    const handleKioskExit = async () => {
        const result = await requestKioskAdminExit();
        if (!result?.ok && result?.reason === 'bridge-unavailable') {
            window.alert('Kiosk exit is available only in the Electron wrapper.');
            return;
        }
        if (!result?.ok && result?.reason === 'admin-password-not-configured') {
            window.alert('Set KIOSK_ADMIN_PASSWORD or KIOSK_ADMIN_PASSWORD_SHA256 before using kiosk exit.');
        }
    };

    const submitPaymentToPopup = (params) => {
        if (!params?.action) {
            throw new Error('Missing PayU redirect URL');
        }

        const form = document.createElement('form');
        form.method = 'POST';
        form.action = params.action;
        form.target = PAYU_POPUP_NAME;
        form.style.display = 'none';

        Object.entries(params).forEach(([key, value]) => {
            if (key === 'action') return;
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = key;
            input.value = String(value ?? '');
            form.appendChild(input);
        });

        document.body.appendChild(form);
        form.submit();
        document.body.removeChild(form);
    };

    const handleInitiatePayment = async (loan) => {
        if (!loan?.loanId) return;
        const popupWidth = 520;
        const popupHeight = 760;
        const left = Math.max(0, Math.round((window.screen.width - popupWidth) / 2));
        const top = Math.max(0, Math.round((window.screen.height - popupHeight) / 2));
        const popupFeatures = `popup=yes,width=${popupWidth},height=${popupHeight},left=${left},top=${top},resizable=yes,scrollbars=yes`;
        let popup = payuPopupRef.current;

        if (!popup || popup.closed) {
            popup = window.open('', PAYU_POPUP_NAME, popupFeatures);
            payuPopupRef.current = popup;
        } else {
            popup.focus();
        }

        if (!popup) {
            setRepaymentState((prev) => ({
                ...prev,
                initiating: '',
                error: 'Popup was blocked. Please allow popups to continue to PayU.'
            }));
            return;
        }

        try {
            popup.document.title = 'Redirecting to PayU';
            popup.document.body.innerHTML = '<div style="font-family:Inter,sans-serif;padding:24px;text-align:center;color:#0f172a;">Redirecting to PayU payment page...</div>';
        } catch (_error) {
            // The form target still works even after cross-origin navigation starts.
        }

        setRepaymentState((prev) => ({ ...prev, initiating: loan.loanId, error: '' }));
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/create-payment`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    loanId: loan.loanId,
                    userId: user.id || null,
                    mobile: user.mobile || ''
                })
            });
            const data = await response.json();
            if (!response.ok || !data.success) {
                throw new Error(data.message || 'Unable to start payment');
            }

            if (launchPayuInKioskWrapper(data)) {
                if (payuPopupRef.current && !payuPopupRef.current.closed) {
                    payuPopupRef.current.close();
                    payuPopupRef.current = null;
                }
                setRepaymentState((prev) => ({
                    ...prev,
                    initiating: ''
                }));
                return;
            }

            submitPaymentToPopup(data);
            popup.focus();

            setRepaymentState((prev) => ({
                ...prev,
                initiating: ''
            }));
        } catch (error) {
            console.error('Payment initiation failed:', error);
            if (payuPopupRef.current && !payuPopupRef.current.closed) {
                payuPopupRef.current.close();
                payuPopupRef.current = null;
            }
            setRepaymentState((prev) => ({
                ...prev,
                initiating: '',
                error: error.message || 'Unable to start payment'
            }));
        }
    };

    const renderContent = () => {
        switch (activeTab) {
            case 'dashboard':
                {
                    const currentJourneyStep = user.aadhaarLast4 ? 3 : 2;
                    const journeySteps = [
                        { id: 1, title: 'Mobile OTP Verified', subtitle: 'Login authentication completed' },
                        { id: 2, title: 'PAN Verified', subtitle: user.panNumber && user.panNumber !== '--' ? `${user.panNumber}` : 'Identity verified successfully' },
                        { id: 3, title: 'KYC Completion', subtitle: 'Aadhaar OTP and selfie verification' },
                        { id: 4, title: 'Loan Offer Selection', subtitle: 'Choose amount and tenure' },
                        { id: 5, title: 'Disbursement', subtitle: 'Amount credited to your bank account' }
                    ];

                    return (
                        <>
                            <section className="dashboard-overview-grid">
                                <section className="dashboard-hero dashboard-hero-refined">
                                    <div className="hero-content">
                                        <p className="hero-kicker">Up To Pre-approved Credit Line</p>
                                        <h1>Up to ₹{user.loanTarget.toLocaleString()}</h1>
                                        <p>Your profile is verified and ready. Continue from the next milestone or review your repayment status.</p>
                                        <div className="hero-cta-row">
                                            <button className="apply-btn" onClick={handleApplyLoan}>
                                                Continue Journey →
                                            </button>
                                            <button className="hero-ghost-btn" onClick={() => setActiveTab('profile')}>
                                                View Profile
                                            </button>
                                        </div>
                                    </div>
                                    <div className="hero-visual-wrap">
                                        <div className="hero-visual">₹</div>
                                        <div className="hero-pill">KYC Status: Verified</div>
                                    </div>
                                </section>

                                <aside className="journey-card">
                                    <div className="journey-head">
                                        <h3>Journey Progress</h3>
                                        <span className="journey-step-count">Step {currentJourneyStep} of 5</span>
                                    </div>
                                    <div className="journey-list">
                                        {journeySteps.map((step) => {
                                            const isCompleted = step.id < currentJourneyStep;
                                            const isCurrent = step.id === currentJourneyStep;
                                            return (
                                                <div
                                                    key={step.id}
                                                    className={`journey-item ${isCompleted ? 'completed' : ''} ${isCurrent ? 'current' : ''}`}
                                                >
                                                    <div className="journey-dot">{isCompleted ? '✓' : step.id}</div>
                                                    <div className="journey-meta">
                                                        <h4>{step.title}</h4>
                                                        <p>{step.subtitle}</p>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </aside>
                            </section>

                            <section className="dashboard-summary-bar">
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Credit Score</span>
                                    <strong style={{ color: creditScoreMeta.color }}>{creditScoreMeta.value}</strong>
                                    <small>{creditScoreMeta.label}</small>
                                </div>
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Profile Completion</span>
                                    <strong>{user.aadhaarLast4 ? '78%' : '52%'}</strong>
                                    <small>{user.aadhaarLast4 ? 'KYC in progress' : 'PAN done, KYC pending'}</small>
                                </div>
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Active Loans</span>
                                    <strong>{activeLoanCount}</strong>
                                    <small>{activeLoanCount ? 'Repayment available' : 'No active liabilities'}</small>
                                </div>
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Next Milestone</span>
                                    <strong>{user.aadhaarLast4 ? 'Offer Select' : 'Complete KYC'}</strong>
                                    <small>{user.aadhaarLast4 ? 'Choose amount and tenure' : 'Verify Aadhaar to continue'}</small>
                                </div>
                            </section>

                            <section className="dashboard-panel-grid">
                                <div className="dashboard-panel dashboard-panel-actions">
                                    <div className="panel-header">
                                        <div>
                                            <p className="panel-kicker">Quick Access</p>
                                            <h3 className="section-title">Quick Actions</h3>
                                        </div>
                                        <span className="panel-chip">2 shortcuts</span>
                                    </div>
                                    <section className="action-grid">
                                        <div className="action-card action-card-repayment" onClick={() => setActiveTab('repayment')}>
                                            <div className="icon-box" style={{ background: '#ecfdf5', color: '#10b981' }}><UiIcon name="pay" /></div>
                                            <div className="action-info action-info-repayment">
                                                <div className="action-info-head">
                                                    <h4>Repayment Service</h4>
                                                    <span className="action-status-chip">
                                                        {activeLoanCount ? `${activeLoanCount} Active Loan${activeLoanCount > 1 ? 's' : ''}` : 'No Active Loan'}
                                                    </span>
                                                </div>
                                                <p>View repayment amount and continue to PayU hosted checkout.</p>
                                            </div>
                                            <div className="action-arrow" aria-hidden="true">
                                                →
                                            </div>
                                        </div>
                                        <div className="action-card" onClick={() => alert("Support agent connecting...")}>
                                            <div className="icon-box" style={{ background: '#fff7ed', color: '#f97316' }}><UiIcon name="support" /></div>
                                            <div className="action-info">
                                                <h4>Help & Support</h4>
                                                <p>Connect with assistance anytime</p>
                                            </div>
                                        </div>
                                    </section>
                                </div>

                                <div className="dashboard-panel dashboard-panel-insights">
                                    <div className="panel-header">
                                        <div>
                                            <p className="panel-kicker">Account Snapshot</p>
                                            <h3 className="section-title">Today&apos;s Overview</h3>
                                        </div>
                                        <span className="panel-chip panel-chip-success">Ready</span>
                                    </div>
                                    <div className="insight-list">
                                        <div className="insight-item">
                                            <span className="insight-icon insight-icon-success">✓</span>
                                            <div>
                                                <h4>Login verified</h4>
                                                <p>Your mobile OTP and PAN details are available in this session.</p>
                                            </div>
                                        </div>
                                        <div className="insight-item">
                                            <span className="insight-icon">₹</span>
                                            <div>
                                                <h4>Pre-approved amount</h4>
                                                <p>Up to ₹{user.loanTarget.toLocaleString('en-IN')} is ready for the next stage.</p>
                                            </div>
                                        </div>
                                        <div className="insight-item">
                                            <span className="insight-icon insight-icon-info">{activeLoanCount}</span>
                                            <div>
                                                <h4>Repayment status</h4>
                                                <p>{activeLoanCount ? `${activeLoanCount} active loan${activeLoanCount > 1 ? 's are' : ' is'} available for repayment.` : 'No active liabilities are currently visible.'}</p>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </section>
                        </>
                    );
                }
            case 'loans':
                return (
                    <div className="profile-section">
                        <div className="profile-header-card repayment-header-card" style={{ background: 'linear-gradient(135deg, #1d4ed8 0%, #3b82f6 100%)' }}>
                            <div className="profile-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>💰</div>
                            <div className="profile-header-info repayment-header-info">
                                <div className="repayment-header-top">
                                    <h2>My Loans</h2>
                                    <span className="kyc-badge repayment-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>
                                        {activeLoanCount} Active Loan{activeLoanCount > 1 ? 's' : ''}
                                    </span>
                                </div>
                                <p className="repayment-header-copy" style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>
                                    {activeLoanCount ? 'Repayment-ready loans are listed below' : 'No outstanding liabilities'}
                                </p>
                            </div>
                        </div>

                        {repaymentState.loans.length ? (
                            <div className="repayment-loan-grid">
                                {repaymentState.loans.map((loan) => (
                                    <div key={loan.loanId} className="repayment-loan-card">
                                        <div className="repayment-loan-head">
                                            <div>
                                                <h3>{loan.loanId}</h3>
                                                <p>{loan.customerName || user.name}</p>
                                            </div>
                                            <span className={`repayment-status-pill ${Number(loan.dueAmount || 0) > 0 ? 'pending' : 'paid'}`}>
                                                {Number(loan.dueAmount || 0) > 0 ? 'Active' : 'Closed'}
                                            </span>
                                        </div>
                                        <div className="repayment-loan-metrics">
                                            <div>
                                                <span>Sanctioned</span>
                                                <strong>₹{Number(loan.sanctionedAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>Total Repayment</span>
                                                <strong>₹{Number(loan.totalRepaymentAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>Repayment Date</span>
                                                <strong>{loan.repaymentDate || '--'}</strong>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div style={{ background: 'white', border: '2px dashed #e2e8f0', borderRadius: '20px', padding: '50px 30px', textAlign: 'center' }}>
                                <div style={{ fontSize: '4rem', marginBottom: '16px' }}>🏦</div>
                                <h3 style={{ color: '#1e293b', fontSize: '1.4rem', marginBottom: '10px' }}>No Active Loans</h3>
                                <p style={{ color: '#64748b', marginBottom: '28px', lineHeight: '1.6' }}>You don't have any active loans right now.<br />Apply instantly with your pre-approved limit.</p>
                                <button className="primary-btn" onClick={() => setActiveTab('dashboard')} style={{ padding: '14px 40px', fontSize: '1rem' }}>Apply Now →</button>
                            </div>
                        )}

                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>{repaymentState.loans.length}</div>
                                <div className="profile-stat-label">Total Loans</div>
                                <div className="profile-stat-sub">Lifetime</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>
                                    ₹{repaymentState.loans.reduce((sum, loan) => sum + Math.max(0, Number(loan.totalRepaymentAmount || 0) - Number(loan.dueAmount || 0)), 0).toLocaleString('en-IN')}
                                </div>
                                <div className="profile-stat-label">Amount Repaid</div>
                                <div className="profile-stat-sub">Visible loans</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#ea580c' }}>Up to ₹{user.loanTarget.toLocaleString('en-IN')}</div>
                                <div className="profile-stat-label">Available Limit</div>
                                <div className="profile-stat-sub">Pre-approved</div>
                            </div>
                        </div>
                    </div>
                );
            case 'repayment':
                return (
                    <div className="profile-section">
                        <div className="profile-header-card repayment-header-card" style={{ background: 'linear-gradient(135deg, #059669 0%, #10b981 100%)' }}>
                            <div className="profile-avatar repayment-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>💳</div>
                            <div className="profile-header-info repayment-header-info">
                                <div className="repayment-header-top">
                                    <h2>Repayment Service</h2>
                                    <span className="kyc-badge repayment-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>
                                        {activeLoanCount ? `${activeLoanCount} Active Loan${activeLoanCount > 1 ? 's' : ''}` : 'No Dues Pending'}
                                    </span>
                                </div>
                                <p className="repayment-header-copy" style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>
                                    View repayment amount and continue to PayU hosted checkout.
                                </p>
                            </div>
                        </div>

                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>
                                    ₹{repaymentState.loans.reduce((sum, loan) => sum + Number(loan.totalRepaymentAmount || 0), 0).toLocaleString('en-IN')}
                                </div>
                                <div className="profile-stat-label">Total Repayment Book</div>
                                <div className="profile-stat-sub">Across visible loans</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>
                                    ₹{repaymentState.loans.reduce((sum, loan) => sum + Number(loan.dueAmount || 0), 0).toLocaleString('en-IN')}
                                </div>
                                <div className="profile-stat-label">Outstanding Due</div>
                                <div className="profile-stat-sub">Payable now</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#f59e0b' }}>{activeLoanCount}</div>
                                <div className="profile-stat-label">Loans Available</div>
                                <div className="profile-stat-sub">Hosted checkout enabled</div>
                            </div>
                        </div>

                        {repaymentState.error && (
                            <div className="repayment-alert">{repaymentState.error}</div>
                        )}

                        {repaymentState.loading ? (
                            <div className="repayment-empty-card">
                                <div style={{ fontSize: '2.6rem', marginBottom: '12px' }}>⏳</div>
                                <h3>Loading repayment details</h3>
                                <p>Please wait while we fetch your loans and payable amount.</p>
                            </div>
                        ) : repaymentState.loans.length ? (
                            <div className="repayment-loan-grid">
                                {repaymentState.loans.map((loan) => (
                                    <div key={loan.loanId} className="repayment-loan-card">
                                        <div className="repayment-loan-head">
                                            <div>
                                                <h3>{loan.loanId}</h3>
                                                <p>{loan.customerName || user.name}</p>
                                            </div>
                                            <span className={`repayment-status-pill ${Number(loan.dueAmount || 0) > 0 ? 'pending' : 'paid'}`}>
                                                {Number(loan.dueAmount || 0) > 0 ? 'Due now' : 'Paid'}
                                            </span>
                                        </div>
                                        <div className="repayment-loan-metrics">
                                            <div>
                                                <span>Total Repayment</span>
                                                <strong>₹{Number(loan.totalRepaymentAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>Outstanding</span>
                                                <strong>₹{Number(loan.dueAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>Repayment Date</span>
                                                <strong>{loan.repaymentDate || '--'}</strong>
                                            </div>
                                        </div>
                                        <div className="repayment-loan-footer">
                                            <div>
                                                <span className="repayment-footer-label">Stage</span>
                                                <strong>{loan.stage || '--'}</strong>
                                            </div>
                                            <button
                                                className="primary-btn repayment-pay-btn"
                                                disabled={Number(loan.dueAmount || 0) <= 0 || repaymentState.initiating === loan.loanId}
                                                onClick={() => handleInitiatePayment(loan)}
                                            >
                                                {repaymentState.initiating === loan.loanId ? 'Redirecting...' : `Pay ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}`}
                                            </button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div className="repayment-empty-card">
                                <div style={{ fontSize: '4rem', marginBottom: '16px' }}>📋</div>
                                <h3>No repayment loans available</h3>
                                <p>Your loan details will appear here once a disbursal-ready journey is available.</p>
                            </div>
                        )}
                    </div>
                );
            case 'profile':
                return (
                    <div className="profile-section">
                        {/* Profile Header Card - Restructured for Large Image */}
                        <div className="profile-header-card" style={{
                            flexDirection: 'column',
                            textAlign: 'center',
                            padding: '60px 20px',
                            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
                            borderRadius: '30px',
                            border: '1px solid rgba(255,255,255,0.05)'
                        }}>
                            <div className="profile-avatar" style={{
                                width: '220px',
                                height: '220px',
                                margin: '0 auto 25px',
                                border: '6px solid rgba(255,255,255,0.1)',
                                boxShadow: '0 20px 40px rgba(0,0,0,0.3)',
                                borderRadius: '24px' // Changed from circle to square box
                            }}>
                                {user.profilePic ? (
                                    <img src={user.profilePic} alt="Profile" style={{ width: '100%', height: '100%', borderRadius: '18px', objectFit: 'cover' }} />
                                ) : (
                                    <div style={{ fontSize: '4rem' }}>{(user.name || 'U').split(' ').map(n => n[0]).join('')}</div>
                                )}
                            </div>

                            <div className="profile-header-info" style={{ marginLeft: 0 }}>
                                <h2 style={{ fontSize: '2.4rem', color: 'white', marginBottom: '8px' }}>{user.name}</h2>
                                <span className="kyc-badge" style={{ fontSize: '1rem', padding: '6px 16px' }}>✓ KYC Verified</span>
                                <p style={{ color: 'rgba(255,255,255,0.5)', margin: '15px 0 0', fontSize: '1rem' }}>
                                    Member since {user.joinedAt ? new Date(user.joinedAt).toLocaleString('en-IN', { month: 'short', year: 'numeric' }) : 'N/A'}
                                </p>
                            </div>
                        </div>

                        {/* Info Grid */}
                        <div className="profile-info-grid">
                            <div className="profile-info-card">
                                <span className="info-label">📱 Mobile Number</span>
                                <span className="info-value">+91 {user.mobile}</span>
                            </div>

                            <div className="profile-info-card">
                                <span className="info-label">🪪 PAN Number</span>
                                <span className="info-value">{user.panNumber || '--'}</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">🆔 Aadhaar (Last 4)</span>
                                <span className="info-value">{getAadhaarDisplayValue(user.aadhaarMaskedUid, user.aadhaarLast4)}</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">📍 PAN Address</span>
                                <span className="info-value">{user.panAddress || '--'}</span>
                            </div>
                        </div>

                        {/* Stats Row */}
                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: creditScoreMeta.color }}>{creditScoreMeta.value}</div>
                                <div className="profile-stat-label">CIBIL Score</div>
                                <div className="profile-stat-sub">{creditScoreMeta.label}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#ea580c' }}>₹{user.loanTarget.toLocaleString('en-IN')}</div>
                                <div className="profile-stat-label">Up To Pre-approved Limit</div>
                                <div className="profile-stat-sub">Available now</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>0</div>
                                <div className="profile-stat-label">Active Loans</div>
                                <div className="profile-stat-sub">{activeLoanCount ? 'Repayment enabled' : 'No liabilities'}</div>
                            </div>
                        </div>
                    </div>
                );
            case 'settings':
                return (
                    <div className="settings-page">
                        <section className="settings-hero">
                            <div className="settings-hero-copy">
                                <p className="settings-kicker">System Preferences</p>
                                <h2>Settings & Security</h2>
                                <p>Review session controls, service status, and support details for this kiosk-assisted account.</p>
                            </div>
                            <div className="settings-version-card">
                                <span>Application Version</span>
                                <strong>v1.0.0</strong>
                                <small>Latest deployed build</small>
                            </div>
                        </section>

                        <section className="settings-grid">
                            <div className="settings-card settings-card-primary">
                                <div className="settings-card-head">
                                    <div>
                                        <p className="settings-card-kicker">Account Control</p>
                                        <h3>Security Overview</h3>
                                    </div>
                                    <span className="settings-status-pill">Protected</span>
                                </div>
                                <div className="settings-list">
                                    <div className="settings-row">
                                        <div>
                                            <strong>OTP Authentication</strong>
                                            <span>Login access is validated using mobile OTP.</span>
                                        </div>
                                        <b>Enabled</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>Session Binding</strong>
                                            <span>PAN, mobile, and bureau matching are checked before profile access.</span>
                                        </div>
                                        <b>Active</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>KYC Continuation</strong>
                                            <span>Your dashboard resumes from the latest verified stage.</span>
                                        </div>
                                        <b>Ready</b>
                                    </div>
                                </div>
                            </div>

                            <div className="settings-card">
                                <div className="settings-card-head">
                                    <div>
                                        <p className="settings-card-kicker">Preferences</p>
                                        <h3>General Settings</h3>
                                    </div>
                                </div>
                                <div className="settings-list">
                                    <div className="settings-row">
                                        <div>
                                            <strong>Language</strong>
                                            <span>Current display language for the kiosk workflow.</span>
                                        </div>
                                        <b>English</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>Notifications</strong>
                                            <span>Journey prompts and repayment reminders remain visible.</span>
                                        </div>
                                        <b>Enabled</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>Support Channel</strong>
                                            <span>Assistance is available through kiosk support escalation.</span>
                                        </div>
                                        <b>Live</b>
                                    </div>
                                </div>
                            </div>

                            <div className="settings-card">
                                <div className="settings-card-head">
                                    <div>
                                        <p className="settings-card-kicker">Service Details</p>
                                        <h3>Institution & Help</h3>
                                    </div>
                                </div>
                                <div className="settings-service-grid">
                                    <div className="settings-service-item">
                                        <span>Registered NBFC</span>
                                        <strong>Pawansut Holding Limited</strong>
                                    </div>
                                    <div className="settings-service-item">
                                        <span>Support Number</span>
                                        <strong>1800-XXX-XXXX</strong>
                                    </div>
                                    <div className="settings-service-item">
                                        <span>Repayment Mode</span>
                                        <strong>PayU Hosted Checkout</strong>
                                    </div>
                                    <div className="settings-service-item">
                                        <span>Verification Mode</span>
                                        <strong>OTP + PAN + KYC</strong>
                                    </div>
                                </div>
                            </div>

                            <div className="settings-card settings-signout-card">
                                <div>
                                    <p className="settings-card-kicker">Session Exit</p>
                                    <h3>Sign Out</h3>
                                    <p className="settings-signout-copy">End this kiosk session securely when you are done reviewing your account.</p>
                                </div>
                                <div style={{ display: 'flex', gap: '12px', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                                    {kioskRuntime.isElectron && (
                                        <button
                                            className="settings-logout-btn"
                                            onClick={handleKioskExit}
                                            style={{
                                                background: kioskRuntime.adminExitConfigured ? '#1e293b' : '#64748b',
                                                color: '#fff'
                                            }}
                                        >
                                            {kioskRuntime.adminExitConfigured ? 'Exit Kiosk' : 'Exit Kiosk Setup'}
                                        </button>
                                    )}
                                    <button className="settings-logout-btn" onClick={handleLogout}>Logout</button>
                                </div>
                            </div>
                        </section>
                    </div>
                );
            default:
                return null;
        }
    };

    return (
        <div className="dashboard-wrapper">
            {/* Confetti / Flower Effect */}
            {confetti.length > 0 && (
                <div className="confetti-container">
                    {confetti.map(p => (
                        <div
                            key={p.id}
                            className="confetti-piece"
                            style={{
                                left: `${p.left}%`,
                                backgroundColor: p.color,
                                animationDelay: `${p.delay}s`,
                                animationDuration: `${p.duration}s`,
                                transform: `rotate(${p.rotate}deg)`
                            }}
                        />
                    ))}
                </div>
            )}

            {/* Congratulations Modal */}
            {showCongrats && (
                <div className="popup-overlay">
                    <div className="popup-box congrats-modal">
                        <div style={{ fontSize: '4rem', marginBottom: '10px' }}>🎊</div>
                        <h2 className="congrats-title">
                            Congratulations, {(user.name && user.name.toLowerCase() !== 'new user') ? user.name.split(' ')[0] : 'Customer'}!
                        </h2>
                        <p style={{ fontSize: '1.2rem', margin: '10px 0' }}>We have something special for you.</p>
                        <div style={{ padding: '20px', background: '#fff7ed', borderRadius: '20px', border: '1px dashed #f97316', margin: '20px 0' }}>
                            <span style={{ color: '#94a3b8', fontSize: '0.9rem', textTransform: 'uppercase', letterSpacing: '1px' }}>Up To Pre-approved Loan Limit</span>
                            <span className="congrats-amount">Up to ₹{user.loanTarget.toLocaleString()}</span>
                            <p style={{ color: '#10b981', fontWeight: '700', margin: 0 }}>✓ Instant Disbursement Available</p>
                        </div>
                        <button className="celebrate-btn" onClick={() => setShowCongrats(false)}>
                            Awesome! Check My Offer →
                        </button>
                    </div>
                </div>
            )}

            {showLogoutConfirm && (
                <div className="popup-overlay">
                    <div className="popup-box" style={{ paddingTop: '28px' }}>
                        <h3 style={{ margin: '0 0 10px', color: '#1e293b' }}>Confirm Logout</h3>
                        <p style={{ marginTop: 0 }}>Do you want to log out from this session?</p>
                        <div style={{ display: 'flex', gap: '12px', marginTop: '18px' }}>
                            <button
                                type="button"
                                onClick={() => setShowLogoutConfirm(false)}
                                style={{ flex: 1, background: '#cb7b18ff', color: '#1e293b', border: 'none', borderRadius: '12px', padding: '12px 16px', fontWeight: 700, cursor: 'pointer' }}
                            >
                                Cancel
                            </button>
                            <button
                                type="button"
                                onClick={confirmLogout}
                                style={{ flex: 1, background: '#dc2626', color: '#fff', border: 'none', borderRadius: '12px', padding: '12px 16px', fontWeight: 700, cursor: 'pointer' }}
                            >
                                Logout
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {/* Floating Sidebar */}
            <nav className="sidebar">
                <div
                    className={`sidebar-icon ${activeTab === 'dashboard' ? 'active' : ''}`}
                    onClick={() => setActiveTab('dashboard')}
                    title="Dashboard"
                ><UiIcon name="home" /></div>
                <div
                    className={`sidebar-icon ${activeTab === 'loans' ? 'active' : ''}`}
                    onClick={() => setActiveTab('loans')}
                    title="My Loans"
                ><UiIcon name="loans" /></div>
                <div
                    className={`sidebar-icon ${activeTab === 'repayment' ? 'active' : ''}`}
                    onClick={() => setActiveTab('repayment')}
                    title="Repayment Service"
                ><UiIcon name="payments" /></div>
                <div
                    className={`sidebar-icon ${activeTab === 'profile' ? 'active' : ''}`}
                    onClick={() => setActiveTab('profile')}
                    title="Profile"
                ><UiIcon name="profile" /></div>

                <div
                    className={`sidebar-icon ${activeTab === 'settings' ? 'active' : ''}`}
                    onClick={() => setActiveTab('settings')}
                    title="Settings"
                ><UiIcon name="settings" /></div>
                <div className="sidebar-icon logout" onClick={handleLogout} title="Log Out"><UiIcon name="logout" /></div>
            </nav>

            <div className="dashboard-container">
                {/* Header */}
                <header className="dashboard-header">
                    <div className="user-welcome">
                        <h2>Welcome back, {user.name}!</h2>
                        <p>Financial freedom is just a click away.</p>
                    </div>
                </header>

                {/* Dynamic Content */}
                {renderContent()}
            </div>
        </div>
    );
}

export default Dashboard;
