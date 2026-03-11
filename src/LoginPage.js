import React, { useState, useEffect } from 'react';
import './LoginPage.css';
import { Link, useNavigate } from 'react-router-dom';

// Carousel and slides are intentionally commented out for LoginPage.
// import Carousel from './Carousel';
// import slide1 from './assets/slide1.png';
// import slide3 from './assets/slide3.png';
// import slide5 from './assets/slide5.png';
// const slides = [
//     {
//         image: slide3,
//         text: "Instant Loans for Salaried Professionals"
//     },
//     {
//         image: process.env.PUBLIC_URL + '/image3_corporate_final.png',
//         text: "Zero Paperwork for Salaried Employees"
//     },
//     {
//         image: slide5,
//         text: "Salary Credited? Get a Top-up instantly!"
//     },
//     {
//         image: slide1,
//         text: "Upgrade Your Lifestyle Today"
//     },
//     {
//         image: process.env.PUBLIC_URL + '/travling.jpg',
//         text: "Travel Now, Pay Later"
//     }
// ];

const LoginPage = () => {
    const [isExistingUser, setIsExistingUser] = useState(false);
    const [formData, setFormData] = useState({
        panNumber: '',
        mobile: '',
        mobileOtp: '',
        consent: false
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
    const [location, setLocation] = useState(null);
    const navigate = useNavigate();

    useEffect(() => {
        if (navigator.geolocation) {
            navigator.geolocation.getCurrentPosition(
                (position) => {
                    const locStr = `${position.coords.latitude}, ${position.coords.longitude}`;
                    setLocation(locStr);
                },
                (error) => {
                    console.warn("Geolocation permission denied or error:", error.message);
                }
            );
        }
    }, []);

    const recordLead = async (mobile, pan = '') => {
        if (!mobile || mobile.length !== 10) return;
        try {
            const baseUrl = process.env.REACT_APP_API_BASE_URL || (window.location.hostname === 'localhost' ? 'http://localhost:5001' : '');
            await fetch(`${baseUrl}/api/record-lead`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mobile,
                    pan,
                    kioskId: process.env.REACT_APP_KIOSK_ID
                })
            });
        } catch (err) {
            console.warn("Lead capture failed:", err);
        }
    };

    // Lead Capture Logic: Record if mobile is filled
    useEffect(() => {
        let timer;
        if (formData.mobile.length === 10) {
            // Immediate capture
            recordLead(formData.mobile, formData.panNumber);

            // Re-capture after 1 min if they are still on the page (checks for PAN update)
            timer = setTimeout(() => {
                recordLead(formData.mobile, formData.panNumber);
            }, 60000);
        }
        return () => clearTimeout(timer);
    }, [formData.mobile, formData.panNumber]);


    const showPopup = (message, type = 'info') => {
        setPopup({ show: true, message, type });
    };

    const closePopup = () => {
        setPopup({ ...popup, show: false });
    };

    const handleChange = (e) => {
        const { name, value, checked, type } = e.target;

        if (name === 'consent' && type === 'checkbox') {
            setFormData({ ...formData, consent: checked });
            return;
        }

        if (name === 'panNumber') {
            setFormData({ ...formData, [name]: value.toUpperCase().slice(0, 10) });
        } else if (name === 'mobile' || name === 'mobileOtp') {
            const val = value.replace(/\D/g, '');
            if (name === 'mobile') {
                setFormData({ ...formData, [name]: val.slice(0, 10) });
            } else {
                setFormData({ ...formData, [name]: val.slice(0, 4) });
            }
        } else {
            setFormData({ ...formData, [name]: value });
        }
    };

    const handleSendOtp = async () => {
        if (formData.mobile.length !== 10) {
            showPopup("Please enter a valid 10-digit mobile number first.", "error");
            return;
        }

        setIsSubmitting(true);
        try {
            const baseUrl = process.env.REACT_APP_API_BASE_URL || (window.location.hostname === 'localhost' ? 'http://localhost:5001' : '');
            const response = await fetch(`${baseUrl}/api/send-otp`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mobile: formData.mobile, purpose: 'login' })
            });

            let data;
            const contentType = response.headers.get("content-type");
            if (contentType && contentType.indexOf("application/json") !== -1) {
                data = await response.json();
            } else {
                const text = await response.text();
                showPopup(`HTTP ${response.status}: ${text.slice(0, 50)}`, "error");
                return;
            }

            if (response.ok) {
                const message = data.devOtp
                    ? `OTP generated for testing: ${data.devOtp}`
                    : "OTP sent successfully to your mobile number.";
                showPopup(message, "success");
                setOtpSent({ ...otpSent, mobile: true });
            } else {
                showPopup(data.message || "Failed to send OTP.", "error");
            }
        } catch (error) {
            console.error("OTP Error:", error);
            showPopup("Server error. Please try again later.", "error");
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        if (!formData.panNumber || !formData.mobile || !formData.mobileOtp) {
            showPopup("Please fill in PAN, Mobile and Verify OTP.", "error");
            return;
        }
        if (!formData.consent) {
            showPopup("Please provide the consent to continue.", "error");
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

        setIsSubmitting(true);
        try {
            const baseUrl = process.env.REACT_APP_API_BASE_URL || (window.location.hostname === 'localhost' ? 'http://localhost:5001' : '');
            const response = await fetch(`${baseUrl}/api/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mobile: formData.mobile,
                    otp: formData.mobileOtp,
                    pan: formData.panNumber,
                    location: location
                })
            });

            let data;
            const contentType = response.headers.get("content-type");
            if (contentType && contentType.indexOf("application/json") !== -1) {
                data = await response.json();
            } else {
                const text = await response.text();
                showPopup(`HTTP ${response.status}: ${text.slice(0, 50)}`, "error");
                return;
            }

            if (response.ok) {
                if (data.user) {
                    localStorage.setItem('user', JSON.stringify(data.user));
                    const displayName = data.user.full_name || 'Customer';
                    const offeredAmount = Number(data.offeredAmount || data.user.loan_target || 50000);
                    const congratsMsg = `Congratulations ${displayName}, you are eligible for ₹${offeredAmount.toLocaleString('en-IN')} pre-approved loan`;
                    showPopup(congratsMsg, "success");
                    setTimeout(() => navigate('/dashboard'), 1400);
                } else if (data.isNewUser) {
                    showPopup("Mobile number verified. Please complete your profile.", "info");
                    navigate('/dashboard');
                }
            } else {
                showPopup(data.message || "Login failed.", "error");
            }
        } catch (error) {
            console.error("Login Error:", error);
            showPopup("Server connection failed.", "error");
        } finally {
            setIsSubmitting(false);
        }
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

            {/* <div className="login-carousel-container">
                <Carousel slides={slides} interval={3500} />
            </div> */}

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">Finn Cube Technologies</p>
                    <h2>{isExistingUser ? 'Welcome Back' : 'Get Started'}</h2>
                    <p className="subtitle">
                        {isExistingUser ? 'Login with your credentials' : 'Quick verify to check your limit.'}
                    </p>

                    <form onSubmit={handleSubmit}>
                        {/* Common Fields: Mobile & OTP (Now First) */}
                        <div className="form-group" style={{ marginTop: '20px' }}>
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
                                    inputMode="none"
                                    data-layout="numeric"
                                    autoComplete="tel"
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
                                    placeholder="Enter 4-digit OTP"
                                    value={formData.mobileOtp}
                                    onChange={handleChange}
                                    required
                                    maxLength="4"
                                    inputMode="none"
                                    data-layout="numeric"
                                    autoComplete="one-time-code"
                                />
                            </div>
                        )}

                        {/* Common Fields: PAN Number (Now Second) */}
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
                                autoComplete="off"
                                spellCheck="false"
                                inputMode="none"
                                data-layout="alphanumeric"
                            />
                        </div>
                        <div className="form-group" style={{ marginTop: '-4px' }}>
                            <label style={{ marginBottom: '8px', color: '#000' }}>Consent <span className="required">*</span></label>
                            <label htmlFor="consent" style={{ display: 'flex', alignItems: 'center', gap: '10px', color: '#000', fontSize: '0.92rem', cursor: 'pointer' }}>
                                <input
                                    type="checkbox"
                                    id="consent"
                                    name="consent"
                                    checked={formData.consent}
                                    onChange={handleChange}
                                    required
                                    style={{ display: 'none' }}
                                />
                                <span
                                    style={{
                                        width: '18px',
                                        height: '18px',
                                        border: '2px solid #64748b',
                                        borderRadius: '3px',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        background: formData.consent ? '#16a34a' : '#fff',
                                        color: '#fff',
                                        fontWeight: '800',
                                        fontSize: '12px',
                                        lineHeight: 1
                                    }}
                                >
                                    {formData.consent ? '✓' : ''}
                                </span>
                                I consent to data processing and credit assessment.
                            </label>
                        </div>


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
