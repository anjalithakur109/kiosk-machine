import React, { useState } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';

function Dashboard() {
    const navigate = useNavigate();
    const [user] = useState({ name: 'Rahul Sharma', loanTarget: 500000 });
    const [activeTab, setActiveTab] = useState('dashboard');

    const handleApplyLoan = () => {
        navigate('/apply-loan');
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
                        <p>KYC Status: Verified</p>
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
                    <button className="logout-btn header-logout" onClick={handleLogout}>Log Out</button>
                </header>

                {/* Dynamic Content */}
                {renderContent()}
            </div>
        </div>
    );
}

export default Dashboard;
