import React, { useState, useEffect } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';

function Dashboard() {
    const navigate = useNavigate();
    const [user, setUser] = useState({
        name: 'Rahul Sharma',
        loanTarget: 500000
    });
    const [activeTab, setActiveTab] = useState('dashboard');
    const [showAmountPopup, setShowAmountPopup] = useState(false);
    const [showCongrats, setShowCongrats] = useState(true);
    const [selectedAmount, setSelectedAmount] = useState(user.loanTarget);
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
                                    Get Money in 5 Mins →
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
                    <div className="placeholder-content">
                        <h2>My Loans</h2>
                        <p>No active loans found. Apply for a new loan today!</p>
                        <button className="primary-btn" onClick={() => setActiveTab('dashboard')} style={{ marginTop: '20px' }}>Apply Now</button>
                    </div>
                );
            case 'payments':
                return (
                    <div className="placeholder-content">
                        <h2>Payments</h2>
                        <p>No payment history available.</p>
                    </div>
                );
            case 'profile':
                return (
                    <div className="placeholder-content">
                        <h2>User Profile</h2>
                        <p>Name: {user.name}</p>
                        <p>Mobile: +91 9998887776</p>
                        <p>KYC Status: Completed</p>
                    </div>
                );
            case 'settings':
                return (
                    <div className="placeholder-content">
                        <h2>Settings</h2>
                        <p>App Version: 1.0.0</p>
                        <p>Notifications: On</p>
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
                >👤</div>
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
