import React, { useState } from 'react';
import './LoginPage.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png'; // Reusing existing slides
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

const SignupPage = () => {
    const [formData, setFormData] = useState({
        fullName: '',
        mobile: '',
        email: '',
        password: '',
        employmentType: 'Salaried',
        monthlySalary: '',
        mobileOtp: '',
        emailOtp: ''
    });

    const [otpSent, setOtpSent] = useState({
        mobile: false,
        email: false
    });

    const navigate = useNavigate();

    const handleChange = (e) => {
        setFormData({ ...formData, [e.target.name]: e.target.value });
    };

    const handleSendOtp = (type) => {
        // Simulate OTP sending
        alert(`OTP sent to your ${type}`);
        setOtpSent({ ...otpSent, [type]: true });
    };

    const handleSubmit = (e) => {
        e.preventDefault();
        console.log('Signup attempt:', formData);
        alert("Account created successfully!");
        navigate('/login');
    };

    return (
        <div className="login-page">
            <div className="login-carousel-container">
                <Carousel slides={slides} interval={3500} />
            </div>
            <div className="login-form-container">
                <div className="form-wrapper" style={{ maxWidth: '600px' }}>
                    <p className="brand-tag">Fintect Cloud</p>
                    <h2>Create Account</h2>
                    <p className="subtitle">Verify your details to get started.</p>

                    <form onSubmit={handleSubmit}>
                        {/* Full Name */}
                        <div className="form-group">
                            <label htmlFor="fullName">Full Name (as per Aadhaar)</label>
                            <input
                                type="text"
                                id="fullName"
                                name="fullName"
                                placeholder="Enter your name exactly as on Aadhaar"
                                value={formData.fullName}
                                onChange={handleChange}
                                required
                            />
                        </div>

                        {/* Mobile Number & OTP */}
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
                                    onClick={() => handleSendOtp('mobile')}
                                >
                                    {otpSent.mobile ? 'Resend OTP' : 'Send OTP'}
                                </button>
                            </div>
                        </div>

                        {otpSent.mobile && (
                            <div className="form-group slide-down">
                                <label htmlFor="mobileOtp">Enter Mobile OTP</label>
                                <input
                                    type="text"
                                    id="mobileOtp"
                                    name="mobileOtp"
                                    placeholder="Enter 4-digit OTP"
                                    value={formData.mobileOtp}
                                    onChange={handleChange}
                                    required
                                    maxLength="4"
                                />
                            </div>
                        )}

                        {/* Official Email & OTP */}
                        <div className="form-group">
                            <label htmlFor="email">Official Email Address</label>
                            <div style={{ display: 'flex', gap: '10px' }}>
                                <input
                                    type="email"
                                    id="email"
                                    name="email"
                                    placeholder="name@company.com"
                                    value={formData.email}
                                    onChange={handleChange}
                                    required
                                    style={{ flex: 1 }}
                                />
                                <button
                                    type="button"
                                    className="secondary-btn"
                                    style={{ padding: '0 20px', fontSize: '0.9rem', whiteSpace: 'nowrap', borderRadius: '12px', width: 'auto', background: 'rgba(255,255,255,0.1)' }}
                                    onClick={() => handleSendOtp('email')}
                                >
                                    {otpSent.email ? 'Resend OTP' : 'Send OTP'}
                                </button>
                            </div>
                        </div>

                        {otpSent.email && (
                            <div className="form-group slide-down">
                                <label htmlFor="emailOtp">Enter Email OTP</label>
                                <input
                                    type="text"
                                    id="emailOtp"
                                    name="emailOtp"
                                    placeholder="Enter 6-digit OTP"
                                    value={formData.emailOtp}
                                    onChange={handleChange}
                                    required
                                    maxLength="6"
                                />
                            </div>
                        )}

                        {/* Employment Type */}
                        <div className="form-group">
                            <label>Employment Type</label>
                            <div className="radio-group">
                                <label className="radio-label">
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
                                <label className="radio-label">
                                    <input
                                        type="radio"
                                        name="employmentType"
                                        value="Self-Employed"
                                        checked={formData.employmentType === 'Self-Employed'}
                                        onChange={handleChange}
                                        required
                                    />
                                    <span>Self-Employed</span>
                                </label>
                            </div>
                        </div>

                        {/* Monthly Salary */}
                        <div className="form-group">
                            <label htmlFor="monthlySalary">Monthly Salary</label>
                            <input
                                type="number"
                                id="monthlySalary"
                                name="monthlySalary"
                                placeholder="Enter your monthly in-hand salary"
                                value={formData.monthlySalary}
                                onChange={handleChange}
                                required
                            />
                        </div>

                        {/* Set Password */}
                        <div className="form-group">
                            <label htmlFor="password">Set Password</label>
                            <input
                                type="password"
                                id="password"
                                name="password"
                                placeholder="Create a strong password"
                                value={formData.password}
                                onChange={handleChange}
                                required
                            />
                        </div>

                        <button type="submit" className="login-btn" style={{ marginTop: '10px' }}>Verify & Create Account</button>

                        <div className="form-footer">
                            <p>Already have an account? <Link to="/login">Login</Link></p>
                        </div>
                    </form>
                </div>
            </div>
        </div>
    );
};

export default SignupPage;
