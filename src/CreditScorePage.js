import React, { useState } from 'react';
import './LoginPage.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png';
import slide3 from './assets/slide3.png';
import slide5 from './assets/slide5.png';
import { useNavigate, Link } from 'react-router-dom';

const slides = [
    { image: slide3, text: "Check Your Credit Score for FREE" },
    { image: slide5, text: "Instant Loan Approval" },
    { image: slide1, text: "Zero Impact on Credit Score" }
];

const CreditScorePage = () => {
    const navigate = useNavigate();
    const [formData, setFormData] = useState({
        panNumber: '',
        mobile: ''
    });
    const [isChecking, setIsChecking] = useState(false);
    const [showResult, setShowResult] = useState(false);
    const [popup, setPopup] = useState({
        show: false,
        message: '',
        type: 'info'
    });

    const showPopup = (message, type = 'info') => {
        setPopup({ show: true, message, type });
    };

    const closePopup = () => {
        setPopup({ ...popup, show: false });
    };

    const handleChange = (e) => {
        const { name, value } = e.target;
        if (name === 'panNumber') {
            setFormData({ ...formData, [name]: value.toUpperCase().slice(0, 10) });
        } else if (name === 'mobile') {
            setFormData({ ...formData, [name]: value.replace(/\D/g, '').slice(0, 10) });
        }
    };

    const handleSubmit = (e) => {
        e.preventDefault();
        if (formData.panNumber.length !== 10) {
            showPopup("Please enter a valid 10-digit PAN Number.", "error");
            return;
        }
        if (formData.mobile.length !== 10) {
            showPopup("Please enter a valid 10-digit Mobile Number.", "error");
            return;
        }

        setIsChecking(true);
        // Simulate credit score check
        setTimeout(() => {
            setIsChecking(false);
            setShowResult(true);
        }, 2000);
    };

    return (
        <div className="login-page">
            {/* Custom Popup Modal */}
            {popup.show && (
                <div className="popup-overlay">
                    <div className={`popup-box ${popup.type}`}>
                        <div className="popup-icon">
                            {popup.type === 'success' ? '✓' : popup.type === 'error' ? '✕' : '!'}
                        </div>
                        <p>{popup.message}</p>
                        <button onClick={closePopup}>OK</button>
                    </div>
                </div>
            )}
            <div className="login-carousel-container">
                <Carousel slides={slides} interval={3000} />
            </div>

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">Fintect Cloud</p>

                    {!showResult ? (
                        <>
                            <h2>Check Credit Score</h2>
                            <p className="subtitle">Enter your details to fetch your real-time credit score.</p>

                            <form onSubmit={handleSubmit}>
                                <div className="form-group">
                                    <label htmlFor="panNumber">PAN Card Number <span className="required">*</span></label>
                                    <input
                                        type="text"
                                        id="panNumber"
                                        name="panNumber"
                                        placeholder="ABCDE1234F"
                                        value={formData.panNumber}
                                        onChange={handleChange}
                                        required
                                        maxLength="10"
                                        autoComplete="off"
                                        spellCheck="false"
                                    />

                                </div>

                                <div className="form-group">
                                    <label htmlFor="mobile">Mobile Number <span className="required">*</span></label>
                                    <input
                                        type="tel"
                                        id="mobile"
                                        name="mobile"
                                        placeholder="9876543210"
                                        value={formData.mobile}
                                        onChange={handleChange}
                                        required
                                        maxLength="10"
                                        inputMode="tel"
                                        autoComplete="tel"
                                    />

                                </div>

                                <button
                                    type="submit"
                                    className="login-btn"
                                    style={{ marginTop: '20px' }}
                                    disabled={isChecking}
                                >
                                    {isChecking ? 'Fetching Score...' : 'Check My Score →'}
                                </button>

                                <div style={{ marginTop: '30px', textAlign: 'center' }}>
                                    <Link to="/" className="back-link">← Back to Start</Link>
                                </div>
                            </form>
                        </>
                    ) : (
                        <div className="result-view slide-down" style={{ textAlign: 'center' }}>
                            <div className="score-badge" style={{
                                width: '120px',
                                height: '120px',
                                borderRadius: '50%',
                                border: '8px solid #10b981',
                                display: 'flex',
                                flexDirection: 'column',
                                justifyContent: 'center',
                                alignItems: 'center',
                                margin: '0 auto 20px',
                                color: '#10b981'
                            }}>
                                <span style={{ fontSize: '2rem', fontWeight: '800' }}>785</span>
                                <small style={{ fontSize: '0.7rem', textTransform: 'uppercase' }}>Excellent</small>
                            </div>

                            <h2 style={{ color: '#1e293b', marginBottom: '10px' }}>Great News!</h2>
                            <p style={{ color: '#64748b', marginBottom: '25px', lineHeight: '1.6' }}>
                                Based on your score, you are eligible for a pre-approved loan of up to
                            </p>

                            <div className="eligible-amount" style={{
                                fontSize: '2.5rem',
                                fontWeight: '800',
                                color: '#ea580c',
                                marginBottom: '30px',
                                background: '#fff7ed',
                                padding: '20px',
                                borderRadius: '20px',
                                display: 'inline-block',
                                width: '100%'
                            }}>
                                ₹50,000
                            </div>

                            <button
                                className="login-btn"
                                onClick={() => navigate('/login')}
                                style={{ width: '100%' }}
                            >
                                Apply Now →
                            </button>

                            <button
                                className="toggle-user-btn"
                                onClick={() => setShowResult(false)}
                                style={{ marginTop: '20px', background: 'none', border: 'none', color: '#94a3b8', textDecoration: 'underline', cursor: 'pointer' }}
                            >
                                Check again
                            </button>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
};

export default CreditScorePage;
