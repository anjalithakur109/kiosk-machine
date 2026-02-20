import React, { useState } from 'react';
import './LoginPage.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png';
import slide3 from './assets/slide3.png';
import slide4 from './assets/slide4.png';
import slide5 from './assets/slide5.png';
import { Link, useNavigate } from 'react-router-dom';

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

    const navigate = useNavigate();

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

    const handleSubmit = (e) => {
        e.preventDefault();
        console.log('Trouble Login Report:', formData);

        // Basic validation for PAN (Indian PAN format: 5 letters, 4 digits, 1 letter)
        const panRegex = /[A-Z]{5}[0-9]{4}[A-Z]{1}/;
        if (!panRegex.test(formData.panNumber)) {
            alert("Please enter a valid PAN number.");
            return;
        }

        // In a real app, you'd send this to your backend
        setTimeout(() => {
            alert("Thank you! Your complaint has been registered. Our team will contact you soon.");
            navigate('/login');
        }, 500);
    };

    return (
        <div className="login-page">
            <div className="login-carousel-container">
                <Carousel slides={slides} interval={4000} />
            </div>

            <div className="login-form-container">
                <div className="form-wrapper">
                    <p className="brand-tag">Fintect Cloud</p>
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


                        <button type="submit" className="login-btn">Submit Complaint</button>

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
