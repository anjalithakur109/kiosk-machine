import React, { useState, useEffect, useCallback } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';

const PROCESSING_FEE_RATE = 0.10;
const GST_ON_FEE_RATE = 0.18;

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

function Dashboard() {
    const navigate = useNavigate();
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
                        setUser(prev => ({
                            ...prev,
                            name: data.user.full_name,
                            profilePic: data.user.profile_pic_url,
                            panNumber: data.user.pan_number || '--',
                            joinedAt: data.user.created_at || null,
                            loanTarget: Number(data.user.loan_target) || prev.loanTarget,
                            aadhaarLast4: data.user.aadhaar_last4 || null,
                            panAddress: data.user.pan_address || null,
                            cibilScore: data.user.cibil_score ?? null
                        }));
                        // Update local storage too
                        localStorage.setItem('user', JSON.stringify(data.user));
                    }
                }
            } catch (err) {
                console.error("Failed to fetch fresh user data:", err);
            }
        };
        fetchUserData();
    }, [user.mobile]);

    const [activeTab, setActiveTab] = useState('dashboard');
    const [showAmountPopup, setShowAmountPopup] = useState(false);
    const [showCongrats, setShowCongrats] = useState(true);
    const [selectedAmount, setSelectedAmount] = useState(user.loanTarget);
    const [selectedTenure, setSelectedTenure] = useState(7);
    const minSelectableAmount = Math.min(10000, user.loanTarget);
    const amountRangePercent = user.loanTarget > minSelectableAmount
        ? ((selectedAmount - minSelectableAmount) / (user.loanTarget - minSelectableAmount)) * 100
        : 100;
    const creditScoreMeta = getCreditScoreMeta(user.cibilScore);

    const computeCharges = useCallback((amount) => {
        const processingFee = amount * PROCESSING_FEE_RATE;
        const gst = processingFee * GST_ON_FEE_RATE;
        return { processingFee, gst };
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
        setShowAmountPopup(true);
    };

    const handleAmountConfirm = () => {
        navigate('/apply-loan', { state: { requestedAmount: selectedAmount } });
    };

    const handleLogout = () => {
        navigate('/');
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
                                    <p>Your profile is verified. You can continue the loan journey instantly.</p>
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

                        <section className="stats-grid">
                            <div className="stat-card">
                                <h3>Credit Score</h3>
                                <div className="value positive" style={{ color: creditScoreMeta.color }}>{creditScoreMeta.value}</div>
                                <small>{creditScoreMeta.label}</small>
                            </div>
                            <div className="stat-card">
                                <h3>Profile Completion</h3>
                                <div className="value">{user.aadhaarLast4 ? '78%' : '52%'}</div>
                                <small>{user.aadhaarLast4 ? 'KYC in progress' : 'PAN done, KYC pending'}</small>
                            </div>
                            <div className="stat-card">
                                <h3>Active Loans</h3>
                                <div className="value">0</div>
                                <small>No active liabilities</small>
                            </div>
                            <div className="stat-card">
                                <h3>Next Milestone</h3>
                                <div className="value neutral">--</div>
                                <small>Complete KYC to view offers</small>
                            </div>
                        </section>

                        <h3 className="section-title">Quick Actions</h3>
                        <section className="action-grid">
                            <div className="action-card" onClick={() => alert("Make a Payment feature coming soon!")}>
                                <div className="icon-box" style={{ background: '#ecfdf5', color: '#10b981' }}><UiIcon name="pay" /></div>
                                <div className="action-info">
                                    <h4>Pay EMI</h4>
                                    <p>No dues pending</p>
                                </div>
                            </div>
                            <div className="action-card" onClick={() => alert("Statement download started...")}>
                                <div className="icon-box" style={{ background: '#eff6ff', color: '#3b82f6' }}><UiIcon name="statement" /></div>
                                <div className="action-info">
                                    <h4>Statement</h4>
                                    <p>Download PDF</p>
                                </div>
                            </div>
                            <div className="action-card" onClick={() => alert("Support agent connecting...")}>
                                <div className="icon-box" style={{ background: '#fff7ed', color: '#f97316' }}><UiIcon name="support" /></div>
                                <div className="action-info">
                                    <h4>Help & Support</h4>
                                    <p>24/7 Assistance</p>
                                </div>
                            </div>
                        </section>
                    </>
                );
                }
            case 'loans':
                return (
                    <div className="profile-section">
                        {/* Header */}
                        <div className="profile-header-card" style={{ background: 'linear-gradient(135deg, #1d4ed8 0%, #3b82f6 100%)' }}>
                            <div className="profile-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>💰</div>
                            <div className="profile-header-info">
                                <h2>My Loans</h2>
                                <span className="kyc-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>0 Active Loans</span>
                                <p style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>No outstanding liabilities</p>
                            </div>
                        </div>

                        {/* Empty State Card */}
                        <div style={{ background: 'white', border: '2px dashed #e2e8f0', borderRadius: '20px', padding: '50px 30px', textAlign: 'center' }}>
                            <div style={{ fontSize: '4rem', marginBottom: '16px' }}>🏦</div>
                            <h3 style={{ color: '#1e293b', fontSize: '1.4rem', marginBottom: '10px' }}>No Active Loans</h3>
                            <p style={{ color: '#64748b', marginBottom: '28px', lineHeight: '1.6' }}>You don't have any active loans right now.<br />Apply instantly with your pre-approved limit.</p>
                            <button className="primary-btn" onClick={() => setActiveTab('dashboard')} style={{ padding: '14px 40px', fontSize: '1rem' }}>Apply Now →</button>
                        </div>

                        {/* Stats Row */}
                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>0</div>
                                <div className="profile-stat-label">Total Loans</div>
                                <div className="profile-stat-sub">Lifetime</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>₹0</div>
                                <div className="profile-stat-label">Amount Repaid</div>
                                <div className="profile-stat-sub">All time</div>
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
            case 'payments':
                return (
                    <div className="profile-section">
                        {/* Header */}
                        <div className="profile-header-card" style={{ background: 'linear-gradient(135deg, #059669 0%, #10b981 100%)' }}>
                            <div className="profile-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>💳</div>
                            <div className="profile-header-info">
                                <h2>Payments</h2>
                                <span className="kyc-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>No Dues Pending</span>
                                <p style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>All payments up to date</p>
                            </div>
                        </div>

                        {/* Stats */}
                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>₹0</div>
                                <div className="profile-stat-label">Total Paid</div>
                                <div className="profile-stat-sub">Lifetime</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>--</div>
                                <div className="profile-stat-label">Next EMI</div>
                                <div className="profile-stat-sub">No upcoming dues</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#f59e0b' }}>0</div>
                                <div className="profile-stat-label">Missed Payments</div>
                                <div className="profile-stat-sub">Perfect record</div>
                            </div>
                        </div>

                        {/* Empty history */}
                        <div style={{ background: 'white', border: '2px dashed #e2e8f0', borderRadius: '20px', padding: '50px 30px', textAlign: 'center' }}>
                            <div style={{ fontSize: '4rem', marginBottom: '16px' }}>📋</div>
                            <h3 style={{ color: '#1e293b', fontSize: '1.4rem', marginBottom: '10px' }}>No Payment History</h3>
                            <p style={{ color: '#64748b', lineHeight: '1.6' }}>Your payment transactions will appear here<br />once you take your first loan.</p>
                        </div>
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
                                <span className="info-value">{user.aadhaarLast4 ? `XXXX XXXX ${user.aadhaarLast4}` : '--'}</span>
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
                                <div className="profile-stat-value" style={{ color: '#ea580c' }}>Up to ₹{user.loanTarget.toLocaleString('en-IN')}</div>
                                <div className="profile-stat-label">Up To Pre-approved Limit</div>
                                <div className="profile-stat-sub">Available now</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>0</div>
                                <div className="profile-stat-label">Active Loans</div>
                                <div className="profile-stat-sub">No liabilities</div>
                            </div>
                        </div>
                    </div>
                );
            case 'settings':
                return (
                    <div className="profile-section">
                        {/* Header */}
                        <div className="profile-header-card" style={{ background: 'linear-gradient(135deg, #6d28d9 0%, #8b5cf6 100%)' }}>
                            <div className="profile-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>⚙️</div>
                            <div className="profile-header-info">
                                <h2>Settings</h2>
                                <span className="kyc-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>v1.0.0</span>
                                <p style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>Manage your preferences</p>
                            </div>
                        </div>

                        {/* Settings Grid */}
                        <div className="profile-info-grid">
                            <div className="profile-info-card">
                                <span className="info-label">🔔 Notifications</span>
                                <span className="info-value">Enabled</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">🌐 Language</span>
                                <span className="info-value">English</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">🔒 Security</span>
                                <span className="info-value">OTP Enabled</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">📱 App Version</span>
                                <span className="info-value">1.0.0 (Latest)</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">🏛️ Registered NBFC</span>
                                <span className="info-value">IDFC First Bank</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">📞 Support</span>
                                <span className="info-value">1800-XXX-XXXX</span>
                            </div>
                        </div>

                        {/* Logout */}
                        <div style={{ background: 'white', border: '1px solid #fee2e2', borderRadius: '20px', padding: '24px', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                            <div>
                                <p style={{ margin: 0, fontWeight: '700', color: '#1e293b' }}>Sign Out</p>
                                <p style={{ margin: '4px 0 0', fontSize: '0.85rem', color: '#64748b' }}>You will be logged out of this session</p>
                            </div>
                            <button onClick={() => navigate('/')} style={{ background: '#fef2f2', color: '#dc2626', border: '1px solid #fecaca', padding: '10px 24px', borderRadius: '12px', fontWeight: '700', cursor: 'pointer', fontSize: '0.95rem' }}>↪ Logout</button>
                        </div>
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


            {/* Amount Selection Popup */}
            {showAmountPopup && (
                <div className="popup-overlay">
                    <div className="popup-box loan-custom-popup">
                        <div className="loan-custom-head">
                            <div className="loan-custom-icon"><UiIcon name="loans" size={24} /></div>
                            <div>
                                <h3>Loan Customization</h3>
                                <p>Adjust amount and tenure within your approved limit.</p>
                            </div>
                        </div>

                        <div className="loan-limit-pill">Max Eligibility: Up to ₹{user.loanTarget.toLocaleString('en-IN')}</div>

                        <div className="loan-custom-fields">
                            <div className="loan-field">
                                <div className="loan-field-head">
                                    <label>Amount Needed</label>
                                </div>
                                <div className="quick-chip-row">
                                    {[0.25, 0.5, 0.75, 1].map((ratio) => {
                                        const amt = ratio === 1
                                            ? user.loanTarget
                                            : Math.max(minSelectableAmount, Math.round(user.loanTarget * ratio));
                                        return (
                                            <button
                                                key={ratio}
                                                type="button"
                                                className={`quick-chip ${selectedAmount === amt ? 'active' : ''}`}
                                                onClick={() => setSelectedAmount(amt)}
                                            >
                                                {Math.round(ratio * 100)}% • ₹{amt.toLocaleString('en-IN')}
                                            </button>
                                        );
                                    })}
                                </div>
                                <input
                                    type="number"
                                    value={selectedAmount}
                                    onChange={(e) => {
                                        const val = Math.max(minSelectableAmount, Math.min(Number(e.target.value), user.loanTarget));
                                        setSelectedAmount(val);
                                    }}
                                    inputMode="none"
                                    data-layout="numeric"
                                    className="loan-amount-input"
                                />
                                <input
                                    type="range"
                                    min={minSelectableAmount}
                                    max={user.loanTarget}
                                    step="1"
                                    value={selectedAmount}
                                    onChange={(e) => setSelectedAmount(Number(e.target.value))}
                                    className="loan-range amount-range"
                                    style={{
                                        background: `linear-gradient(to right, #ea580c 0%, #ea580c ${amountRangePercent}%, #e2e8f0 ${amountRangePercent}%, #e2e8f0 100%)`
                                    }}
                                />
                                <div className="loan-range-hint">
                                    <span>Min: ₹{Math.round(minSelectableAmount).toLocaleString('en-IN')}</span>
                                    <span>Max: ₹{user.loanTarget.toLocaleString('en-IN')}</span>
                                </div>
                            </div>

                            <div className="loan-field">
                                <div className="loan-field-head">
                                    <label>Loan Tenure</label>
                                    <span className="loan-field-chip">{selectedTenure} Days</span>
                                </div>
                                <div className="quick-chip-row">
                                    {[7, 15, 30, 45].map((days) => (
                                        <button
                                            key={days}
                                            type="button"
                                            className={`quick-chip ${selectedTenure === days ? 'active' : ''}`}
                                            onClick={() => setSelectedTenure(days)}
                                        >
                                            {days} Days
                                        </button>
                                    ))}
                                </div>
                                <input
                                    type="range"
                                    min="7"
                                    max="45"
                                    step="1"
                                    value={selectedTenure}
                                    onChange={(e) => setSelectedTenure(Number(e.target.value))}
                                    className="loan-range tenure-range"
                                />
                                <div className="loan-range-hint">
                                    <span>Min: 7 Days</span>
                                    <span>Max: 45 Days</span>
                                </div>
                            </div>

                            {(() => {
                                const { processingFee, gst } = computeCharges(selectedAmount);
                                const interest = selectedAmount * 0.01 * selectedTenure;
                                const disbursement = selectedAmount - processingFee - gst;
                                const totalRepayable = disbursement + interest;
                                const fmt = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;
                                return (
                                    <div className="loan-breakdown-card">
                                        <div className="loan-breakdown-row">
                                            <span>Loan Amount</span>
                                            <strong>₹{selectedAmount.toLocaleString('en-IN')}</strong>
                                        </div>
                                        <div className="loan-breakdown-row">
                                            <span>Processing Fee (10%)</span>
                                            <strong className="minus">− {fmt(processingFee)}</strong>
                                        </div>
                                        <div className="loan-breakdown-row">
                                            <span>GST on Fee (18%)</span>
                                            <strong className="minus">− {fmt(gst)}</strong>
                                        </div>
                                        <div className="loan-breakdown-row dashed">
                                            <span>Interest (1% x {selectedTenure} days)</span>
                                            <strong className="plus">+ {fmt(interest)}</strong>
                                        </div>
                                        <div className="loan-breakdown-row">
                                            <span className="key">You Will Receive</span>
                                            <strong className="disbursement">{fmt(disbursement)}</strong>
                                        </div>
                                        <div className="loan-breakdown-total">
                                            <span>Total Repayable</span>
                                            <strong>{fmt(totalRepayable)}</strong>
                                        </div>
                                    </div>
                                );
                            })()}
                        </div>

                        <div className="loan-popup-actions">
                            <button type="button" onClick={() => setShowAmountPopup(false)} className="loan-action-secondary">Back</button>
                            <button type="button" onClick={handleAmountConfirm} className="loan-action-primary">Proceed to Offers</button>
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
                    className={`sidebar-icon ${activeTab === 'payments' ? 'active' : ''}`}
                    onClick={() => setActiveTab('payments')}
                    title="Payments"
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
                <div className="sidebar-spacer"></div>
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
