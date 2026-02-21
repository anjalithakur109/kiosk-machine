import React, { useState, useEffect } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';

function Dashboard() {
    const navigate = useNavigate();
    const [user] = useState(() => {
        const storedUser = JSON.parse(localStorage.getItem('user') || '{}');
        return {
            name: storedUser.full_name || 'User',
            mobile: storedUser.mobile_number || '--',
            loanTarget: 50000,
            profilePic: storedUser.profile_pic_url || null
        };
    });

    const [activeTab, setActiveTab] = useState('dashboard');
    const [showAmountPopup, setShowAmountPopup] = useState(false);
    const [showCongrats, setShowCongrats] = useState(true);
    const [selectedAmount, setSelectedAmount] = useState(user.loanTarget);
    const [selectedTenure, setSelectedTenure] = useState(7);
    const [confetti, setConfetti] = useState([]);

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
                return (
                    <>
                        {/* Hero Section: Main CTA */}
                        <section className="dashboard-hero">
                            <div className="hero-content">
                                <h1>₹{user.loanTarget.toLocaleString()}</h1>
                                <p>Pre-approved Instant Loan Limit</p>
                                <button className="apply-btn" onClick={handleApplyLoan}>
                                    Get Money Instantly →
                                </button>
                            </div>
                            <div className="hero-visual">₹</div>
                        </section>

                        {/* Quick Stats */}
                        <section className="stats-grid">
                            <div className="stat-card">
                                <h3>Credit Score</h3>
                                <div className="value positive">785</div>
                                <small>Excellent</small>
                            </div>
                            <div className="stat-card">
                                <h3>Active Loans with Us</h3>
                                <div className="value">0</div>
                                <small>No active liabilities</small>
                            </div>
                            <div className="stat-card">
                                <h3>Next EMI Due</h3>
                                <div className="value neutral">--</div>
                                <small>Relax! Nothing due.</small>
                            </div>
                        </section>

                        {/* Quick Actions */}
                        <h3 className="section-title">Quick Actions</h3>
                        <section className="action-grid">
                            <div className="action-card" onClick={() => alert("Make a Payment feature coming soon!")}>
                                <div className="icon-box" style={{ background: '#ecfdf5', color: '#10b981' }}>₹</div>
                                <div className="action-info">
                                    <h4>Pay EMI</h4>
                                    <p>No dues pending</p>
                                </div>
                            </div>
                            <div className="action-card" onClick={() => alert("Statement download started...")}>
                                <div className="icon-box" style={{ background: '#eff6ff', color: '#3b82f6' }}>📄</div>
                                <div className="action-info">
                                    <h4>Statement</h4>
                                    <p>Download PDF</p>
                                </div>
                            </div>
                            <div className="action-card" onClick={() => alert("Support agent connecting...")}>
                                <div className="icon-box" style={{ background: '#fff7ed', color: '#f97316' }}>🎧</div>
                                <div className="action-info">
                                    <h4>Help & Support</h4>
                                    <p>24/7 Assistance</p>
                                </div>
                            </div>
                        </section>
                    </>
                );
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
                                <div className="profile-stat-value" style={{ color: '#ea580c' }}>₹50,000</div>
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
                        {/* Profile Header Card */}
                        <div className="profile-header-card">
                            <div className="profile-avatar">
                                {user.profilePic ? (
                                    <img src={user.profilePic} alt="Profile" style={{ width: '100%', height: '100%', borderRadius: '50%', objectFit: 'cover' }} />
                                ) : (
                                    user.name.split(' ').map(n => n[0]).join('')
                                )}
                            </div>

                            <div className="profile-header-info">
                                <h2>{user.name}</h2>
                                <span className="kyc-badge">✓ KYC Verified</span>
                                <p style={{ color: '#64748b', margin: '6px 0 0', fontSize: '0.9rem' }}>Member since Feb 2025</p>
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
                                <span className="info-value">ABCDE1234F</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">📧 Email</span>
                                <span className="info-value">rahul.sharma@company.com</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">🏦 Linked Bank</span>
                                <span className="info-value">IDFC First Bank</span>
                            </div>
                        </div>

                        {/* Stats Row */}
                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>785</div>
                                <div className="profile-stat-label">CIBIL Score</div>
                                <div className="profile-stat-sub">Excellent</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#ea580c' }}>₹50,000</div>
                                <div className="profile-stat-label">Pre-approved Limit</div>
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
                        <h2 className="congrats-title">Congratulations, {user.name.split(' ')[0]}!</h2>
                        <p style={{ fontSize: '1.2rem', margin: '10px 0' }}>We have something special for you.</p>
                        <div style={{ padding: '20px', background: '#fff7ed', borderRadius: '20px', border: '1px dashed #f97316', margin: '20px 0' }}>
                            <span style={{ color: '#94a3b8', fontSize: '0.9rem', textTransform: 'uppercase', letterSpacing: '1px' }}>Pre-approved Loan Limit</span>
                            <span className="congrats-amount">₹{user.loanTarget.toLocaleString()}</span>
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
                    <div className="popup-box info">
                        <div className="popup-icon">💰</div>
                        <h3>Loan Customization</h3>
                        <p>Customize your loan amount based on your maximum eligibility of <strong>₹{user.loanTarget.toLocaleString()}</strong></p>

                        <div className="amount-selector-container" style={{ margin: '30px 0' }}>
                            <div className="amount-display-box" style={{ marginBottom: '20px' }}>
                                <label style={{ display: 'block', color: '#64748b', fontSize: '0.9rem', marginBottom: '8px' }}>Amount Needed (₹)</label>
                                <input
                                    type="number"
                                    value={selectedAmount}
                                    onChange={(e) => {
                                        const val = Math.min(Number(e.target.value), user.loanTarget);
                                        setSelectedAmount(val);
                                    }}
                                    inputMode="none"
                                    data-layout="numeric"
                                    style={{
                                        width: '100%',
                                        fontSize: '2rem',
                                        textAlign: 'center',
                                        fontWeight: '800',
                                        color: '#ea580c',
                                        border: 'none',
                                        background: '#fff7ed',
                                        padding: '15px',
                                        borderRadius: '16px'
                                    }}
                                />


                            </div>

                            <input
                                type="range"
                                min="10000"
                                max={user.loanTarget}
                                step="5000"
                                value={selectedAmount}
                                onChange={(e) => setSelectedAmount(Number(e.target.value))}
                                style={{
                                    width: '100%',
                                    accentColor: '#ea580c',
                                    height: '8px',
                                    borderRadius: '4px',
                                    cursor: 'pointer'
                                }}
                            />
                            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', color: '#94a3b8', marginTop: '10px' }}>
                                <span>Min: ₹10,000</span>
                                <span>Max: ₹{user.loanTarget.toLocaleString()}</span>
                            </div>

                            {/* Tenure Slider */}
                            <div style={{ marginTop: '24px' }}>
                                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '8px' }}>
                                    <label style={{ color: '#64748b', fontSize: '0.9rem', fontWeight: '600' }}>Loan Tenure</label>
                                    <span style={{ background: '#fff7ed', color: '#ea580c', fontWeight: '800', fontSize: '1.1rem', padding: '4px 16px', borderRadius: '999px', border: '1px solid #fed7aa' }}>
                                        {selectedTenure} Days
                                    </span>
                                </div>
                                <input
                                    type="range"
                                    min="7"
                                    max="45"
                                    step="1"
                                    value={selectedTenure}
                                    onChange={(e) => setSelectedTenure(Number(e.target.value))}
                                    style={{
                                        width: '100%',
                                        accentColor: '#3b82f6',
                                        height: '8px',
                                        borderRadius: '4px',
                                        cursor: 'pointer'
                                    }}
                                />
                                <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '0.85rem', color: '#94a3b8', marginTop: '8px' }}>
                                    <span>Min: 7 Days</span>
                                    <span>Max: 45 Days</span>
                                </div>
                            </div>

                            {/* Live Breakdown */}
                            {(() => {
                                const processingFee = selectedAmount * 0.10;
                                const gst = processingFee * 0.18;
                                const interest = selectedAmount * 0.01 * selectedTenure;
                                const disbursement = selectedAmount - processingFee - gst;
                                const totalRepayable = disbursement + interest;
                                const fmt = (n) => `₹${Math.round(n).toLocaleString('en-IN')}`;
                                return (
                                    <div style={{
                                        marginTop: '20px',
                                        background: '#f8fafc',
                                        border: '1px solid #e2e8f0',
                                        borderRadius: '16px',
                                        padding: '16px',
                                        fontSize: '0.9rem'
                                    }}>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px', color: '#475569' }}>
                                            <span>Loan Amount</span>
                                            <strong style={{ color: '#1e293b' }}>₹{selectedAmount.toLocaleString('en-IN')}</strong>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px', color: '#475569' }}>
                                            <span>Processing Fee (10%)</span>
                                            <strong style={{ color: '#ef4444' }}>− {fmt(processingFee)}</strong>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px', color: '#475569' }}>
                                            <span>GST on Processing Fee (18%)</span>
                                            <strong style={{ color: '#ef4444' }}>− {fmt(gst)}</strong>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '14px', paddingBottom: '14px', borderBottom: '1px dashed #e2e8f0', color: '#475569' }}>
                                            <span>Interest (1%/day × {selectedTenure} days)</span>
                                            <strong style={{ color: '#f59e0b' }}>+ {fmt(interest)}</strong>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '10px' }}>
                                            <span style={{ fontWeight: '700', color: '#1e293b' }}>You will receive</span>
                                            <strong style={{ color: '#10b981', fontSize: '1.05rem' }}>{fmt(disbursement)}</strong>
                                        </div>
                                        <div style={{ display: 'flex', justifyContent: 'space-between', background: '#fff7ed', padding: '10px 14px', borderRadius: '10px', marginTop: '4px' }}>
                                            <span style={{ fontWeight: '700', color: '#ea580c' }}>Total Repayable</span>
                                            <strong style={{ color: '#ea580c', fontSize: '1.1rem' }}>{fmt(totalRepayable)}</strong>
                                        </div>
                                    </div>
                                );
                            })()}
                        </div>

                        <div style={{ display: 'flex', gap: '10px' }}>
                            <button type="button" onClick={() => setShowAmountPopup(false)} style={{ background: '#f1f5f9', color: '#475569' }}>Back</button>
                            <button type="button" onClick={handleAmountConfirm} style={{ background: '#ea580c', color: 'white' }}>Proceed to Offers</button>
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
                >🏠</div>
                <div
                    className={`sidebar-icon ${activeTab === 'loans' ? 'active' : ''}`}
                    onClick={() => setActiveTab('loans')}
                    title="My Loans"
                >💰</div>
                <div
                    className={`sidebar-icon ${activeTab === 'payments' ? 'active' : ''}`}
                    onClick={() => setActiveTab('payments')}
                    title="Payments"
                >💳</div>
                <div
                    className={`sidebar-icon ${activeTab === 'profile' ? 'active' : ''}`}
                    onClick={() => setActiveTab('profile')}
                    title="Profile"
                    style={user.profilePic ? { overflow: 'hidden', padding: 0 } : {}}
                >
                    {user.profilePic ? (
                        <img src={user.profilePic} alt="Profile" style={{ width: '100%', height: '100%', objectFit: 'cover' }} />
                    ) : '👤'}
                </div>

                <div
                    className={`sidebar-icon ${activeTab === 'settings' ? 'active' : ''}`}
                    onClick={() => setActiveTab('settings')}
                    title="Settings"
                >⚙️</div>
                <div className="sidebar-spacer"></div>
                <div className="sidebar-icon logout" onClick={handleLogout} title="Log Out">↪️</div>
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
