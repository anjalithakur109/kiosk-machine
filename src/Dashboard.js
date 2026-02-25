import React, { useState, useEffect, useRef, useCallback } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';

const PROCESSING_FEE_RATE = 0.10;
const GST_ON_FEE_RATE = 0.18;

const SPIN_SEGMENTS = [
    { label: '5% Off\nFee', color: '#f97316', textColor: '#fff', emoji: '🎉' },
    { label: '₹100\nCashback', color: '#3b82f6', textColor: '#fff', emoji: '💰' },
    { label: 'Try\nAgain', color: '#e2e8f0', textColor: '#475569', emoji: '🔄' },
    { label: '10% Off\nFee', color: '#10b981', textColor: '#fff', emoji: '✨' },
    { label: '₹50\nCashback', color: '#8b5cf6', textColor: '#fff', emoji: '💸' },
    { label: 'Free\nEMI Day', color: '#f59e0b', textColor: '#fff', emoji: '🎁' },
    { label: 'Try\nAgain', color: '#e2e8f0', textColor: '#475569', emoji: '🔄' },
    { label: '₹200\nCashback', color: '#ef4444', textColor: '#fff', emoji: '🏆' },
];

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
            panAddress: storedUser.pan_address || null
        };
    });

    // Fetch fresh user data on mount to ensure profile pic etc. are up to date
    useEffect(() => {
        const fetchUserData = async () => {
            if (!user.mobile || user.mobile === '--') return;
            try {
                const baseUrl = process.env.REACT_APP_API_BASE_URL || (window.location.hostname === 'localhost' ? 'http://localhost:5001' : '');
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
                            panAddress: data.user.pan_address || null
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

    // ── Spin Wheel State ──
    const canvasRef = useRef(null);

    const [isSpinning, setIsSpinning] = useState(false);
    const [spinResult, setSpinResult] = useState(null);
    const [hasSpun, setHasSpun] = useState(false);
    const [showSpinResult, setShowSpinResult] = useState(false);
    const spinRef = useRef({ rotation: 0, rafId: null });
    const getWheelSize = () => {
        if (window.innerHeight > window.innerWidth) {
            return Math.max(350, Math.min(430, Math.floor(window.innerWidth * 0.92)));
        }
        return 340;
    };
    const [wheelSize, setWheelSize] = useState(() => getWheelSize());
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

    // ── Spin Wheel Helpers ──
    const drawWheel = useCallback((rotation) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const ctx = canvas.getContext('2d');
        const cx = canvas.width / 2;
        const cy = canvas.height / 2;
        const r = cx - 8;
        const numSeg = SPIN_SEGMENTS.length;
        const arc = (2 * Math.PI) / numSeg;

        ctx.clearRect(0, 0, canvas.width, canvas.height);

        // Shadow behind wheel
        ctx.save();
        ctx.shadowColor = 'rgba(0,0,0,0.25)';
        ctx.shadowBlur = 20;
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, 2 * Math.PI);
        ctx.fillStyle = '#fff';
        ctx.fill();
        ctx.restore();

        SPIN_SEGMENTS.forEach((seg, i) => {
            const startAngle = rotation + i * arc;
            const endAngle = startAngle + arc;
            const midAngle = startAngle + arc / 2;

            // Segment fill
            ctx.beginPath();
            ctx.moveTo(cx, cy);
            ctx.arc(cx, cy, r, startAngle, endAngle);
            ctx.closePath();
            ctx.fillStyle = seg.color;
            ctx.fill();
            ctx.strokeStyle = 'rgba(255,255,255,0.6)';
            ctx.lineWidth = 2;
            ctx.stroke();

            // Emoji
            ctx.save();
            ctx.translate(
                cx + Math.cos(midAngle) * (r * 0.72),
                cy + Math.sin(midAngle) * (r * 0.72)
            );
            ctx.rotate(midAngle + Math.PI / 2);
            ctx.font = `${canvas.width * 0.055}px serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(seg.emoji, 0, -canvas.width * 0.12);
            ctx.restore();

            // Label
            ctx.save();
            ctx.translate(
                cx + Math.cos(midAngle) * (r * 0.52),
                cy + Math.sin(midAngle) * (r * 0.52)
            );
            ctx.rotate(midAngle + Math.PI / 2);
            ctx.fillStyle = seg.textColor;
            ctx.font = `bold ${canvas.width * 0.042}px Inter, sans-serif`;
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            const lines = seg.label.split('\n');
            lines.forEach((ln, li) => {
                ctx.fillText(ln, 0, (li - (lines.length - 1) / 2) * canvas.width * 0.052);
            });
            ctx.restore();
        });

        // Center hub
        ctx.beginPath();
        ctx.arc(cx, cy, r * 0.1, 0, 2 * Math.PI);
        const hubGrad = ctx.createRadialGradient(cx, cy, 0, cx, cy, r * 0.1);
        hubGrad.addColorStop(0, '#fff');
        hubGrad.addColorStop(1, '#f1f5f9');
        ctx.fillStyle = hubGrad;
        ctx.fill();
        ctx.strokeStyle = '#cbd5e1';
        ctx.lineWidth = 2;
        ctx.stroke();
    }, []);

    useEffect(() => {
        const handleResize = () => setWheelSize(getWheelSize());
        window.addEventListener('resize', handleResize);
        return () => window.removeEventListener('resize', handleResize);
    }, []);

    useEffect(() => {
        drawWheel(spinRef.current.rotation);
    }, [activeTab, wheelSize, drawWheel]);

    const handleSpin = () => {
        if (isSpinning || hasSpun) return;
        setIsSpinning(true);

        const numSeg = SPIN_SEGMENTS.length;
        const arc = (2 * Math.PI) / numSeg;
        // Pick a random winning index
        const winIndex = Math.floor(Math.random() * numSeg);
        // Total spin: 5 full turns + land exactly on winning segment centre
        const targetAngle = 5 * 2 * Math.PI + (2 * Math.PI - (winIndex * arc + arc / 2));
        const startAngle = spinRef.current.rotation;
        const totalDelta = targetAngle - (startAngle % (2 * Math.PI)) + (5 * 2 * Math.PI);
        const duration = 4000; // ms
        let start = null;

        const easeOut = (t) => 1 - Math.pow(1 - t, 4);

        const animate = (ts) => {
            if (!start) start = ts;
            const elapsed = ts - start;
            const progress = Math.min(elapsed / duration, 1);
            const currentAngle = startAngle + totalDelta * easeOut(progress);
            spinRef.current.rotation = currentAngle;
            drawWheel(currentAngle);

            if (progress < 1) {
                spinRef.current.rafId = requestAnimationFrame(animate);
            } else {
                setIsSpinning(false);
                setHasSpun(true);
                setSpinResult(SPIN_SEGMENTS[winIndex]);
                setShowSpinResult(true);
            }
        };

        spinRef.current.rafId = requestAnimationFrame(animate);
    };

    // Initial draw after mount
    useEffect(() => {
        drawWheel(0);
        const ref = spinRef.current;
        return () => cancelAnimationFrame(ref.rafId);
    }, [drawWheel, wheelSize]);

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

                        {/* 🎡 Spin Wheel Section */}
                        <div className="spin-wheel-section">
                            <div className="spin-wheel-header">
                                <span className="spin-wheel-badge">🎁 Lucky Draw</span>
                                <h3 className="spin-wheel-title">Spin & Win Exclusive Offers!</h3>
                                <p className="spin-wheel-subtitle">Try your luck — win cashback &amp; fee discounts on your next loan</p>
                            </div>

                            <div className="spin-wheel-arena">
                                {/* Pointer */}
                                <div className="spin-wheel-pointer">▼</div>

                                {/* Canvas */}
                                <div className="spin-canvas-wrap">
                                    <canvas
                                        ref={canvasRef}
                                        width={wheelSize}
                                        height={wheelSize}
                                        className="spin-canvas"
                                    />
                                </div>
                            </div>

                            <button
                                className={`spin-btn ${isSpinning ? 'spinning' : ''} ${hasSpun ? 'spun' : ''}`}
                                onClick={handleSpin}
                                disabled={isSpinning || hasSpun}
                            >
                                {isSpinning ? '🌀 Spinning…' : hasSpun ? '✅ Done!' : '🎰 SPIN NOW'}
                            </button>

                            {hasSpun && !showSpinResult && spinResult && (
                                <p className="spin-result-teaser">
                                    You won: <strong>{spinResult.emoji} {spinResult.label.replace('\n', ' ')}</strong>
                                </p>
                            )}
                        </div>

                        {/* Spin Result Modal */}
                        {showSpinResult && spinResult && (
                            <div className="popup-overlay" onClick={() => setShowSpinResult(false)}>
                                <div className="popup-box spin-result-modal" onClick={e => e.stopPropagation()}>
                                    <div className="spin-result-emoji">{spinResult.emoji}</div>
                                    <h2 className="spin-result-title">You Won!</h2>
                                    <div className="spin-result-prize" style={{ background: spinResult.color }}>
                                        <span>{spinResult.label.replace('\n', ' ')}</span>
                                    </div>
                                    <p style={{ color: '#64748b', marginTop: '16px', fontSize: '0.95rem', lineHeight: 1.6 }}>
                                        Your reward has been added to your account.<br />Apply for a loan to redeem it!
                                    </p>
                                    <button
                                        className="celebrate-btn"
                                        style={{ marginTop: '20px' }}
                                        onClick={() => { setShowSpinResult(false); setActiveTab('dashboard'); }}
                                    >
                                        Apply for Loan →
                                    </button>
                                    <button
                                        onClick={() => setShowSpinResult(false)}
                                        style={{ background: 'none', border: 'none', color: '#94a3b8', marginTop: '8px', cursor: 'pointer', fontSize: '0.9rem', width: '100%' }}
                                    >
                                        Close
                                    </button>
                                </div>
                            </div>
                        )}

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
                        <h2 className="congrats-title">
                            Congratulations, {(user.name && user.name.toLowerCase() !== 'new user') ? user.name.split(' ')[0] : 'Customer'}!
                        </h2>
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
                                const { processingFee, gst } = computeCharges(selectedAmount);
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
