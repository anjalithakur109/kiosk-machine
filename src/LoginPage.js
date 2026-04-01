import React, { useState, useEffect } from 'react';
import './LoginPage.css';
import { Link, useNavigate } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';
import { useLanguage } from './languageContext';
import { getLocalizedName } from './nameLocalization';

const preserveFirstProfilePic = (nextUser) => {
    const existingUser = JSON.parse(localStorage.getItem('user') || '{}');
    const existingProfilePic = String(existingUser.profile_pic_url || '').trim();
    const nextProfilePic = String(nextUser?.profile_pic_url || '').trim();

    if (existingProfilePic && existingProfilePic !== nextProfilePic) {
        return { ...nextUser, profile_pic_url: existingProfilePic };
    }

    return nextUser;
};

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
    const { language } = useLanguage();
    const VisibilityIcon = ({ visible }) => (
        <svg
            viewBox="0 0 24 24"
            width="24"
            height="24"
            aria-hidden="true"
            focusable="false"
        >
            <path
                d="M2 12C4.4 7.8 8 5.7 12 5.7S19.6 7.8 22 12c-2.4 4.2-6 6.3-10 6.3S4.4 16.2 2 12Z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                strokeLinejoin="round"
            />
            <circle
                cx="12"
                cy="12"
                r="3"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.8"
            />
            {visible ? null : (
                <path
                    d="M4 4l16 16"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.8"
                    strokeLinecap="round"
                />
            )}
        </svg>
    );

    const [formData, setFormData] = useState({
        panNumber: '',
        mobile: '',
        email: '',
        mobileOtp: '',
        emailOtp: '',
        consent: false
    });

    const [otpSent, setOtpSent] = useState({
        mobile: false,
        email: false
    });

    const [popup, setPopup] = useState({
        show: false,
        message: '',
        type: 'info',
        autoCloseMs: 0
    });

    const [isSubmitting, setIsSubmitting] = useState(false);
    const [isSendingOtp, setIsSendingOtp] = useState(false);
    const [otpCooldown, setOtpCooldown] = useState(0);
    const [location, setLocation] = useState(null);
    const [showSensitiveFields, setShowSensitiveFields] = useState({
        mobile: false,
        panNumber: false
    });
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
            const baseUrl = getApiBaseUrl();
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


    useEffect(() => {
        if (!popup.show || !popup.autoCloseMs) return undefined;
        const timer = setTimeout(() => {
            setPopup((prev) => ({ ...prev, show: false, autoCloseMs: 0 }));
        }, popup.autoCloseMs);
        return () => clearTimeout(timer);
    }, [popup.autoCloseMs, popup.show]);

    useEffect(() => {
        if (otpCooldown <= 0) return undefined;
        const timer = setTimeout(() => {
            setOtpCooldown((prev) => Math.max(0, prev - 1));
        }, 1000);
        return () => clearTimeout(timer);
    }, [otpCooldown]);

    const isValidMobileNumber = (mobile) => /^[6-9]\d{9}$/.test(mobile);

    const showPopup = (message, type = 'info', options = {}) => {
        setPopup({
            show: true,
            message,
            type,
            autoCloseMs: Number(options.autoCloseMs) || 0
        });
    };

    const closePopup = () => {
        setPopup({ ...popup, show: false, autoCloseMs: 0 });
    };

    const toggleFieldVisibility = (fieldName) => {
        setShowSensitiveFields((prev) => ({
            ...prev,
            [fieldName]: !prev[fieldName]
        }));
    };

    const handleChange = (e) => {
        const { name, value, checked, type } = e.target;

        if (name === 'consent' && type === 'checkbox') {
            setFormData({ ...formData, consent: checked });
            return;
        }

        if (name === 'panNumber') {
            setFormData({ ...formData, [name]: value.toUpperCase().slice(0, 10) });
        } else if (name === 'mobile' || name === 'mobileOtp' || name === 'emailOtp') {
            const val = value.replace(/\D/g, '');
            if (name === 'mobile') {
                const nextMobile = val.slice(0, 10);
                if (nextMobile.length > 0 && !/^[6-9]/.test(nextMobile)) {
                    return;
                }
                setFormData({ ...formData, [name]: nextMobile });
            } else {
                setFormData({ ...formData, [name]: val.slice(0, 4) });
            }
        } else {
            setFormData({ ...formData, [name]: value });
        }
    };

    const isValidEmail = (email) => /\S+@\S+\.\S+/.test(String(email).trim());

    const handleSendOtp = async (type) => {
        if (type === 'mobile') {
            if (!isValidMobileNumber(formData.mobile)) {
                showPopup("Please provide a valid mobile number.", "error");
                return;
            }
        } else if (!isValidEmail(formData.email)) {
            showPopup("Please provide a valid email address.", "error");
            return;
        }

        if (otpCooldown > 0) return;

        setIsSendingOtp(true);
        const baseUrl = getApiBaseUrl();
        try {
            const response = await fetch(`${baseUrl}/api/send-otp`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(
                    type === 'mobile'
                        ? { mobile: formData.mobile, purpose: 'login' }
                        : { email: String(formData.email).trim(), purpose: 'login' }
                )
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
                    : type === 'mobile'
                        ? "OTP sent successfully to your mobile number."
                        : "OTP sent successfully to your email address.";
                showPopup(message, "success", { autoCloseMs: 2000 });
                setOtpSent({ ...otpSent, [type]: true });
                setOtpCooldown(30);
            } else {
                showPopup(data.message || "Failed to send OTP.", "error");
            }
        } catch (error) {
            console.error("OTP Error:", error);
            if (error instanceof TypeError) {
                showPopup(`Cannot connect to API server at ${baseUrl || 'current origin'}. Start backend and try again.`, "error");
            } else {
                showPopup("Server error. Please try again later.", "error");
            }
        } finally {
            setIsSendingOtp(false);
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        if (!formData.panNumber || !formData.mobile || !formData.email || !formData.mobileOtp || !formData.emailOtp) {
            showPopup("Please fill in PAN, Mobile, Email and verify both OTPs.", "error");
            return;
        }
        if (formData.panNumber.length !== 10) {
            showPopup("Please enter a valid 10-digit PAN Number.", "error");
            return;
        }
        if (!isValidMobileNumber(formData.mobile)) {
            showPopup("Please provide a valid mobile number.", "error");
            return;
        }
        if (!isValidEmail(formData.email)) {
            showPopup("Please provide a valid email address.", "error");
            return;
        }
        if (!formData.consent) {
            setFormData((prev) => ({ ...prev, consent: true }));
        }

        setIsSubmitting(true);
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    mobile: formData.mobile,
                    otp: formData.mobileOtp,
                    email: String(formData.email).trim(),
                    emailOtp: formData.emailOtp,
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
                    const mergedUser = preserveFirstProfilePic(data.user);
                    localStorage.setItem('user', JSON.stringify(mergedUser));
                    const displayName = mergedUser.full_name || 'Customer';
                    const localizedDisplayName = getLocalizedName(displayName, language) || displayName;
                    const offeredAmount = Number(data.offeredAmount || mergedUser.loan_target || 50000);
                    const congratsMsg = `Congratulations ${localizedDisplayName}, you are eligible for up to ₹${offeredAmount.toLocaleString('en-IN')} pre-approved loan`;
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
                        {!popup.autoCloseMs && <button onClick={closePopup}>OK</button>}
                    </div>
                </div>
            )}

            {/* <div className="login-carousel-container">
                <Carousel slides={slides} interval={3500} />
            </div> */}

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">FinnCube Technologies</p>
                    <h2>Get Started</h2>
                    <p className="subtitle">Quick verify to check your limit.</p>

                    <form onSubmit={handleSubmit} autoComplete="off">
                        {/* Common Fields: Mobile & OTP (Now First) */}
                        <div className="form-group" style={{ marginTop: '20px' }}>
                            <label htmlFor="mobile">Mobile Number <span className="required">*</span></label>
                            <div className="input-with-toggle">
                                <input
                                    type={showSensitiveFields.mobile ? 'text' : 'password'}
                                    id="mobile"
                                    name="mobile"
                                    placeholder="9876543210"
                                    value={formData.mobile}
                                    onChange={handleChange}
                                    required
                                    maxLength="10"
                                    inputMode="none"
                                    data-layout="numeric"
                                    autoComplete="off"
                                    autoCorrect="off"
                                    autoCapitalize="off"
                                    spellCheck="false"
                                />
                                <button
                                    type="button"
                                    className="visibility-toggle-btn"
                                    onClick={() => toggleFieldVisibility('mobile')}
                                    aria-label={showSensitiveFields.mobile ? 'Hide mobile number' : 'Show mobile number'}
                                    aria-pressed={showSensitiveFields.mobile}
                                >
                                    <VisibilityIcon visible={showSensitiveFields.mobile} />
                                </button>
                            </div>
                            <button
                                type="button"
                                className="secondary-btn"
                                style={{ marginTop: '10px', width: '100%', borderRadius: '12px' }}
                                onClick={() => handleSendOtp('mobile')}
                                disabled={isSendingOtp || otpCooldown > 0}
                            >
                                {isSendingOtp
                                    ? 'Sending OTP...'
                                    : otpCooldown > 0
                                        ? `Resend OTP in ${otpCooldown}s`
                                        : otpSent.mobile
                                            ? 'Resend OTP'
                                            : 'Send OTP'}
                            </button>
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

                        <div className="form-group">
                            <label htmlFor="email">Email Address <span className="required">*</span></label>
                            <input
                                type="email"
                                id="email"
                                name="email"
                                placeholder="name@company.com"
                                value={formData.email}
                                onChange={handleChange}
                                required
                                inputMode="email"
                                data-layout="email"
                                autoComplete="off"
                                autoCorrect="off"
                                autoCapitalize="off"
                                spellCheck="false"
                            />
                            <button
                                type="button"
                                className="secondary-btn"
                                style={{ marginTop: '10px', width: '100%', borderRadius: '12px' }}
                                onClick={() => handleSendOtp('email')}
                                disabled={isSendingOtp || otpCooldown > 0}
                            >
                                {isSendingOtp
                                    ? 'Sending OTP...'
                                    : otpCooldown > 0
                                        ? `Resend OTP in ${otpCooldown}s`
                                        : otpSent.email
                                            ? 'Resend OTP'
                                            : 'Send OTP'}
                            </button>
                        </div>

                        {otpSent.email && (
                            <div className="form-group slide-down">
                                <label htmlFor="emailOtp">Verify Email OTP <span className="required">*</span></label>
                                <input
                                    type="text"
                                    id="emailOtp"
                                    name="emailOtp"
                                    placeholder="Enter 4-digit OTP"
                                    value={formData.emailOtp}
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
                            <div className="input-with-toggle">
                                <input
                                    type={showSensitiveFields.panNumber ? 'text' : 'password'}
                                    id="panNumber"
                                    name="panNumber"
                                    placeholder="ABCDE1234F"
                                    value={formData.panNumber}
                                    onChange={handleChange}
                                    required
                                    maxLength="10"
                                    autoComplete="new-password"
                                    autoCorrect="off"
                                    autoCapitalize="characters"
                                    spellCheck="false"
                                    inputMode="none"
                                    data-layout="alphanumeric"
                                />
                                <button
                                    type="button"
                                    className="visibility-toggle-btn"
                                    onClick={() => toggleFieldVisibility('panNumber')}
                                    aria-label={showSensitiveFields.panNumber ? 'Hide PAN number' : 'Show PAN number'}
                                    aria-pressed={showSensitiveFields.panNumber}
                                >
                                    <VisibilityIcon visible={showSensitiveFields.panNumber} />
                                </button>
                            </div>
                        </div>
                        <div className="form-group" style={{ marginTop: '-4px' }}>
                            <label style={{ marginBottom: '15px', color: '#000', fontSize: '1.08rem', fontWeight: 700 }}>Consent <span className="required">*</span></label>
                            <label htmlFor="consent" style={{ display: 'flex', alignItems: 'center', gap: '14px', color: '#000', fontSize: '1.08rem', cursor: 'pointer', lineHeight: 1.45 }}>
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
                                        width: '24px',
                                        height: '24px',
                                        border: '2px solid #64748b',
                                        borderRadius: '4px',
                                        display: 'inline-flex',
                                        alignItems: 'center',
                                        justifyContent: 'center',
                                        background: formData.consent ? '#16a34a' : '#fff',
                                        color: '#fff',
                                        fontWeight: '800',
                                        fontSize: '20px',
                                        lineHeight: 1
                                    }}
                                >
                                    {formData.consent ? '✓' : ''}
                                </span>
                                I consent to data processing and credit assessment.
                            </label>
                        </div>

                        <button type="submit" className="login-btn" style={{ marginTop: '10px' }} disabled={isSubmitting}>
                            {isSubmitting ? 'Verifying...' : 'Continue'}
                        </button>

                        <div className="form-footer">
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
