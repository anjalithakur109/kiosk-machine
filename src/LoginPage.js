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
    const [formData, setFormData] = useState({
        fullName: '',
        mobile: '',
        aadhaarLast4: '',
        otp: ''
    });

    const [otpSent, setOtpSent] = useState(false);

    const navigate = useNavigate();

    const handleChange = (e) => {
        // Limit Aadhaar last 4 digits to 4 chars
        if (e.target.name === 'aadhaarLast4' && e.target.value.length > 4) return;
        setFormData({ ...formData, [e.target.name]: e.target.value });
    };

    const handleSendOtp = () => {
        if (formData.mobile.length !== 10) {
            alert("Please enter a valid 10-digit mobile number first.");
            return;
        }
        alert(`OTP sent to ${formData.mobile}`);
        setOtpSent(true);
    };

    const handleSubmit = (e) => {
        e.preventDefault();
        console.log('Login attempt:', formData);

        // Basic validation
        if (formData.aadhaarLast4.length !== 4) {
            alert("Please enter the last 4 digits of your Aadhaar.");
            return;
        }

        if (otpSent && formData.otp) {
            // Logic for verifying OTP and logging in
            alert("Login Successful!");
            navigate('/dashboard'); // Placeholder
        } else {
            alert("Please verify OTP first.");
        }
    };

    return (
        <div className="login-page">
            <div className="login-carousel-container">
                <Carousel slides={slides} interval={3500} />
            </div>

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">Fintect Cloud</p>
                    <h2>Welcome Back</h2>
                    <p className="subtitle">Login securely with your details.</p>

                    <form onSubmit={handleSubmit}>
                        {/* Full Name */}
                        <div className="form-group">
                            <label htmlFor="fullName">Full Name</label>
                            <input
                                type="text"
                                id="fullName"
                                name="fullName"
                                placeholder="Enter your full name"
                                value={formData.fullName}
                                onChange={handleChange}
                                required
                            />
                        </div>

                        {/* Mobile Number & Send OTP */}
                        <div className="form-group">
                            <label htmlFor="mobile">Mobile Number</label>
                            <div style={{ display: 'flex', gap: '10px' }}>
                                <input
                                    type="tel"
                                    id="mobile"
                                    name="mobile"
                                    placeholder="9876543210"
                                    value={formData.mobile}
                                    onChange={handleChange}
                                    required
                                    style={{ flex: 1 }}
                                />
                                <button
                                    type="button"
                                    className="secondary-btn"
                                    style={{ padding: '0 20px', fontSize: '0.9rem', whiteSpace: 'nowrap', borderRadius: '12px', width: 'auto', background: 'rgba(255,255,255,0.1)' }}
                                    onClick={handleSendOtp}
                                >
                                    {otpSent ? 'Resend OTP' : 'Send OTP'}
                                </button>
                            </div>
                        </div>

                        {/* Last 4 Digits of Aadhaar */}
                        <div className="form-group">
                            <label htmlFor="aadhaarLast4">Last 4 Digits of Aadhaar</label>
                            <input
                                type="text"
                                id="aadhaarLast4"
                                name="aadhaarLast4"
                                placeholder="Ex: 1234"
                                value={formData.aadhaarLast4}
                                onChange={handleChange}
                                required
                                maxLength="4"
                                pattern="\d{4}"
                                title="Please enter exactly 4 digits"
                            />
                        </div>

                        {/* Enter OTP - Conditional */}
                        {otpSent && (
                            <div className="form-group slide-down">
                                <label htmlFor="otp">Enter OTP</label>
                                <input
                                    type="text"
                                    id="otp"
                                    name="otp"
                                    placeholder="Enter OTP received on mobile"
                                    value={formData.otp}
                                    onChange={handleChange}
                                    required={otpSent}
                                />
                            </div>
                        )}

                        <button type="submit" className="login-btn">Verify & Login</button>

                        <div className="form-footer">
                            <p>Don't have an account? <Link to="/signup">Sign up</Link></p>
                            <div className="forgot-password">
                                <Link to="/forgot-password">Trouble Logging in?</Link>
                            </div>
                        </div>

                        <div style={{ marginTop: '20px', textAlign: 'center' }}>
                            <Link to="/" style={{ color: '#94a3b8', fontSize: '0.9rem', textDecoration: 'none' }}>← Back to Start</Link>
                        </div>
                    </form>
                </div>
            </div>
        </div>
    );
};

export default LoginPage;
