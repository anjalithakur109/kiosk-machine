import React, { useState } from 'react';
import './LoginPage.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png';
import slide3 from './assets/slide3.png';
import slide4 from './assets/slide4.png';
import slide5 from './assets/slide5.png';
import { Link, useNavigate } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';

const slides = [
    { image: slide3, text: "We're Here to Help" },
    { image: slide4, text: "Fast Resolution" },
    { image: slide5, text: "24/7 Support" },
    { image: slide1, text: "Secure Communication" }
];

const TroubleLoginPage = () => {
    const [formData, setFormData] = useState({
        email: '',
        contactNo: '',
        panNumber: '',
        issueDescription: ''
    });
    const [popup, setPopup] = useState({ show: false, message: '', type: 'info' });
    const [isSubmitting, setIsSubmitting] = useState(false);

    const navigate = useNavigate();
    const showPopup = (message, type = 'info') => setPopup({ show: true, message, type });
    const closePopup = () => setPopup((prev) => ({ ...prev, show: false }));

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
            console.warn("Lead capture failed (silent)", err);
        }
    };

    // Lead Capture Logic
    React.useEffect(() => {
        let timer;
        if (formData.contactNo.length === 10) {
            recordLead(formData.contactNo, formData.panNumber);
            timer = setTimeout(() => {
                recordLead(formData.contactNo, formData.panNumber);
            }, 60000);
        }
        return () => clearTimeout(timer);
    }, [formData.contactNo, formData.panNumber]);


    const handleChange = (e) => {
        const { name, value } = e.target;
        if (name === 'panNumber') {
            setFormData({ ...formData, [name]: value.toUpperCase() });
        } else {
            setFormData({ ...formData, [name]: value });
        }
    };

    const handleSubmit = async (e) => {
        e.preventDefault();

        const panRegex = /[A-Z]{5}[0-9]{4}[A-Z]{1}/;
        if (!panRegex.test(formData.panNumber)) {
            showPopup("Please enter a valid PAN number.", "error");
            return;
        }
        if (!/^[6-9]\d{9}$/.test(formData.contactNo)) {
            showPopup("Please provide a valid mobile number.", "error");
            return;
        }

        setIsSubmitting(true);
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/trouble-login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    ...formData,
                    kioskId: process.env.REACT_APP_KIOSK_ID || ''
                })
            });
            const data = await response.json();

            if (!response.ok || !data.success) {
                throw new Error(data.message || 'Unable to submit complaint.');
            }

            showPopup(data.message || 'Your complaint has been registered.', 'success');
            setTimeout(() => navigate('/login'), 1200);
        } catch (error) {
            showPopup(error.message || 'Unable to submit complaint.', 'error');
        } finally {
            setIsSubmitting(false);
        }
    };

    return (
        <div className="login-page">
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
                <Carousel slides={slides} interval={4000} />
            </div>

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">FinnCube Technologies</p>
                    <h2>Trouble Logging In?</h2>
                    <p className="subtitle">Submit your details and we'll help you get back in.</p>

                    <form onSubmit={handleSubmit}>
                        {/* Contact Number (Now First) */}
                        <div className="form-group">
                            <label htmlFor="contactNo">Contact Number</label>
                            <input
                                type="tel"
                                id="contactNo"
                                name="contactNo"
                                placeholder="Enter your 10-digit mobile number"
                                value={formData.contactNo}
                                onChange={handleChange}
                                required
                                pattern="[0-9]{10}"
                                title="Please enter a valid 10-digit mobile number"
                                inputMode="none"
                                data-layout="numeric"
                                autoComplete="tel"
                            />
                        </div>

                        {/* Email Address */}
                        <div className="form-group">
                            <label htmlFor="email">Email Address</label>
                            <input
                                type="email"
                                id="email"
                                name="email"
                                placeholder="Enter your registered email"
                                value={formData.email}
                                onChange={handleChange}
                                required
                                inputMode="none"
                                data-layout="alphanumeric"
                            />
                        </div>

                        {/* PAN Number */}
                        <div className="form-group">
                            <label htmlFor="panNumber">PAN Number</label>
                            <input
                                type="text"
                                id="panNumber"
                                name="panNumber"
                                placeholder="Enter your 10-character PAN"
                                value={formData.panNumber}
                                onChange={handleChange}
                                required
                                maxLength="10"
                                style={{ textTransform: 'uppercase' }}
                                autoComplete="off"
                                spellCheck="false"
                                inputMode="none"
                                data-layout="alphanumeric"
                            />
                        </div>

                        {/* Issue Description */}
                        <div className="form-group">
                            <label htmlFor="issueDescription">Describe the Issue</label>
                            <textarea
                                id="issueDescription"
                                name="issueDescription"
                                placeholder="Tell us what's happening..."
                                value={formData.issueDescription}
                                onChange={handleChange}
                                required
                                style={{ minHeight: '120px' }}
                                inputMode="none"
                                data-layout="alphanumeric"
                            ></textarea>
                        </div>

                        <button type="submit" className="login-btn" disabled={isSubmitting}>
                            {isSubmitting ? 'Submitting...' : 'Submit Complaint'}
                        </button>

                        <div className="form-footer">
                            <p>Remembered your password? <Link to="/login">Back to Login</Link></p>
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

export default TroubleLoginPage;
