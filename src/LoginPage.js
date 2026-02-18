import React, { useState } from 'react';
import './LoginPage.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png';
import slide3 from './assets/slide3.png';
import slide4 from './assets/slide4.png';
import slide5 from './assets/slide5.png';
import { Link, useNavigate } from 'react-router-dom';

const slides = [
    { image: slide3, text: "Empower Your Career" },
    { image: slide4, text: "Financial Freedom" },
    { image: slide5, text: "Achieve Your Dreams" },
    { image: slide1, text: "Secure Your Future" },
    { image: slide3, text: "Instant Approval" }
];

const LoginPage = () => {
    const [isExistingUser, setIsExistingUser] = useState(false);
    const [formData, setFormData] = useState({
        employmentType: 'Salaried',
        name: '',
        panNumber: '',
        mobile: '',
        mobileOtp: '',
        officialEmail: ''
    });

    const [otpSent, setOtpSent] = useState({
        mobile: false
    });

    const [popup, setPopup] = useState({
        show: false,
        message: '',
        type: 'info'
    });

    const [isSubmitting, setIsSubmitting] = useState(false);
    const navigate = useNavigate();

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
        } else if (name === 'mobile' || name === 'mobileOtp') {
            const val = value.replace(/\D/g, '');
            if (name === 'mobile') {
                setFormData({ ...formData, [name]: val.slice(0, 10) });
            } else {
                setFormData({ ...formData, [name]: val.slice(0, 6) });
            }
        } else {
            setFormData({ ...formData, [name]: value });
        }
    };

    const handleSendOtp = () => {
        if (formData.mobile.length !== 10) {
            showPopup("Please enter a valid 10-digit mobile number first.", "error");
            return;
        }
        showPopup(`OTP sent to mobile: ${formData.mobile}`, "success");
        setOtpSent({ ...otpSent, mobile: true });
    };

    const handleSubmit = (e) => {
        e.preventDefault();

        if (isExistingUser) {
            // Existing User Login Logic
            if (!formData.panNumber || !formData.mobile || !formData.mobileOtp) {
                showPopup("Please fill in PAN, Mobile and Verify OTP.", "error");
                return;
            }
            if (formData.panNumber.length !== 10) {
                showPopup("Please enter a valid 10-digit PAN Number.", "error");
                return;
            }
            setIsSubmitting(true);
            setTimeout(() => {
                showPopup(`Welcome back! You are now logged in.`, "success");
                setIsSubmitting(false);
                setTimeout(() => navigate('/dashboard'), 1500);
            }, 1000);
            return;
        }

        // New User Flow
        if (!formData.name || !formData.officialEmail || !formData.panNumber || !formData.mobile) {
            showPopup("Please fill in all required fields.", "error");
            return;
        }

        if (!formData.officialEmail.includes('@') || !formData.officialEmail.includes('.')) {
            showPopup("Please enter a valid official email address.", "error");
            return;
        }

        if (formData.panNumber.length !== 10) {
            showPopup("Please enter a valid 10-digit PAN Number.", "error");
            return;
        }

        if (formData.mobile.length !== 10) {
            showPopup("Please enter a valid 10-digit Mobile Number.", "error");
            return;
        }

        if (!otpSent.mobile || !formData.mobileOtp) {
            showPopup("Please verify Mobile OTP first.", "error");
            return;
        }

        setIsSubmitting(true);
        setTimeout(() => {
            showPopup(`Welcome ${formData.name}! Your account has been created.`, "success");
            setIsSubmitting(false);
            setTimeout(() => navigate('/dashboard'), 1500);
        }, 1500);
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
                <Carousel slides={slides} interval={3500} />
            </div>

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">Fintect Cloud</p>
                    <h2>{isExistingUser ? 'Welcome Back' : 'Get Started'}</h2>
                    <p className="subtitle">
                        {isExistingUser ? 'Login with your credentials' : 'Enter your details to continue.'}
                    </p>

                    <form onSubmit={handleSubmit}>
                        {!isExistingUser ? (
                            <>
                                {/* New User Fields */}
                                <div className="form-group">
                                    <label>Employment type <span className="required">*</span></label>
                                    <div className="radio-group">
                                        <label className={`radio-label ${formData.employmentType === 'Salaried' ? 'active' : ''}`}>
                                            <input
                                                type="radio"
                                                name="employmentType"
                                                value="Salaried"
                                                checked={formData.employmentType === 'Salaried'}
                                                onChange={handleChange}
                                                required
                                            />
                                            <span>Salaried</span>
                                        </label>
                                        <label className={`radio-label ${formData.employmentType === 'Self-Employed' ? 'active' : ''}`}>
                                            <input
                                                type="radio"
                                                name="employmentType"
                                                value="Self-Employed"
                                                checked={formData.employmentType === 'Self-Employed'}
                                                onChange={handleChange}
                                                required
                                            />
                                            <span>Self Employed</span>
                                        </label>
                                    </div>
                                </div>

                                <div className="form-group">
                                    <label htmlFor="name">Name <span className="required">*</span></label>
                                    <input
                                        type="text"
                                        id="name"
                                        name="name"
                                        placeholder="Enter your full name"
                                        value={formData.name}
                                        onChange={handleChange}
                                        required
                                    />
                                </div>

                                <div className="form-group">
                                    <label htmlFor="officialEmail">Official Email Address <span className="required">*</span></label>
                                    <input
                                        type="email"
                                        id="officialEmail"
                                        name="officialEmail"
                                        placeholder="name@company.com"
                                        value={formData.officialEmail}
                                        onChange={handleChange}
                                        required
                                    />
                                </div>
                            </>
                        ) : null}

                        {/* Common Fields: PAN Number */}
                        <div className="form-group">
                            <label htmlFor="panNumber">PAN Number <span className="required">*</span></label>
                            <input
                                type="text"
                                id="panNumber"
                                name="panNumber"
                                placeholder="ABCDE1234F"
                                value={formData.panNumber}
                                onChange={handleChange}
                                required
                                maxLength="10"
                            />
                        </div>

                        {/* Common Fields: Mobile & OTP */}
                        <div className="form-group">
                            <label htmlFor="mobile">Mobile Number <span className="required">*</span></label>
                            <div style={{ display: 'flex', gap: '10px' }}>
                                <input
                                    type="tel"
                                    id="mobile"
                                    name="mobile"
                                    placeholder="9876543210"
                                    value={formData.mobile}
                                    onChange={handleChange}
                                    required
                                    maxLength="10"
                                    style={{ flex: 1 }}
                                />
                                <button
                                    type="button"
                                    className="secondary-btn"
                                    style={{ padding: '0 15px', fontSize: '0.85rem', whiteSpace: 'nowrap', borderRadius: '12px', width: 'auto' }}
                                    onClick={handleSendOtp}
                                >
                                    {otpSent.mobile ? 'Resend' : 'Send OTP'}
                                </button>
                            </div>
                        </div>

                        {otpSent.mobile && (
                            <div className="form-group slide-down">
                                <label htmlFor="mobileOtp">Verify Mobile OTP <span className="required">*</span></label>
                                <input
                                    type="text"
                                    id="mobileOtp"
                                    name="mobileOtp"
                                    placeholder="Enter 6-digit OTP"
                                    value={formData.mobileOtp}
                                    onChange={handleChange}
                                    required
                                    maxLength="6"
                                />
                            </div>
                        )}

                        <button type="submit" className="login-btn" style={{ marginTop: '10px' }} disabled={isSubmitting}>
                            {isSubmitting ? 'Verifying...' : (isExistingUser ? 'Login' : 'Continue')}
                        </button>

                        <div className="form-footer">
                            <button
                                type="button"
                                className="toggle-user-btn"
                                onClick={() => setIsExistingUser(!isExistingUser)}
                            >
                                {isExistingUser ? "New user? Get started" : "Already a user? Login"}
                            </button>
                            <div className="forgot-password">
                                <Link to="/trouble-login" className="trouble-link">Trouble Logging in?</Link>
                            </div>
                        </div>

                        <div style={{ marginTop: '20px', textAlign: 'center' }}>
                            <Link to="/" className="back-link">← Back to Start</Link>
                        </div>
                    </form>
                </div>
            </div>
        </div>
    );
};

export default LoginPage;
