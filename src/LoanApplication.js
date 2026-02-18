import React, { useState, useEffect, useRef } from 'react';
import './LoanApplication.css';
import { useNavigate, useLocation } from 'react-router-dom';

function LoanApplication() {
    const navigate = useNavigate();
    const location = useLocation();
    const requestedAmount = location.state?.requestedAmount || 500000;

    const [step, setStep] = useState(1);
    const [loading, setLoading] = useState(false);
    const [livePhoto, setLivePhoto] = useState(null);
    const [fetchedData, setFetchedData] = useState(null);
    const [aadhaarNumber, setAadhaarNumber] = useState('');
    const [selectedOffer, setSelectedOffer] = useState(null);
    const [bankDetails, setBankDetails] = useState({
        accountNumber: '',
        ifscCode: ''
    });
    const videoRef = useRef(null);

    // Mock Data Fetching
    useEffect(() => {
        if (step === 1) {
            setLoading(true);
            setTimeout(() => {
                setFetchedData({
                    name: 'Rahul Sharma',
                    pan: 'ABCDE1234F',
                    mobile: '9998887776',
                    cibil: 785
                });
                setLoading(false);
            }, 2000);
        }
    }, [step]);

    // Camera Access
    useEffect(() => {
        if (step === 4 && videoRef.current) {
            navigator.mediaDevices.getUserMedia({ video: true })
                .then(stream => {
                    videoRef.current.srcObject = stream;
                })
                .catch(err => console.error("Camera Error:", err));
        }
    }, [step]);

    // Penny Drop Simulation
    useEffect(() => {
        if (step === 5) {
            setLoading(true);
            setTimeout(() => {
                setLoading(false);
                setStep(6);
            }, 3000);
        }
    }, [step]);

    const handleSelectOffer = (offer) => {
        setSelectedOffer(offer);
        setStep(3); // Now goes to Bank Details
    };

    const handleBankDetailsSubmit = (e) => {
        e.preventDefault();
        if (bankDetails.accountNumber.length < 10 || bankDetails.ifscCode.length !== 11) {
            alert("Please enter valid account number and 11-digit IFSC code.");
            return;
        }
        setStep(4); // Now goes to KYC
    };

    const handleCapture = () => {
        const canvas = document.createElement('canvas');
        canvas.width = videoRef.current.videoWidth;
        canvas.height = videoRef.current.videoHeight;
        canvas.getContext('2d').drawImage(videoRef.current, 0, 0);
        setLivePhoto(canvas.toDataURL('image/png'));
        // Stop stream
        const stream = videoRef.current.srcObject;
        if (stream) stream.getTracks().forEach(track => track.stop());
    };

    const handleSelfieSubmit = () => {
        setStep(5); // Advance to Penny Drop
    };

    const handleAadhaarSubmit = (e) => {
        e.preventDefault();
        if (aadhaarNumber.length !== 12) {
            alert("Please enter a valid 12-digit Aadhaar number.");
            return;
        }
        setLoading(true);
        setTimeout(() => {
            setLoading(false);
            setStep(7); // Advance to Disbursement Summary
        }, 1500);
    };

    const handleDisburse = () => {
        setLoading(true);
        setTimeout(() => {
            setLoading(false);
            setStep(8); // Final Success
            setTimeout(() => navigate('/dashboard'), 3000);
        }, 2000);
    };

    const formatINR = (amt) => `₹${Number(amt).toLocaleString('en-IN')}`;

    const offers = [
        { bank: 'HDFC Bank', amount: formatINR(requestedAmount), interest: '10.5%', tenure: '60 Months' },
        { bank: 'ICICI Bank', amount: formatINR(requestedAmount * 0.9), interest: '10.2%', tenure: '48 Months' },
        { bank: 'SBI', amount: formatINR(requestedAmount), interest: '9.8%', tenure: '72 Months' },
        { bank: 'Axis Bank', amount: formatINR(requestedAmount * 0.95), interest: '11.0%', tenure: '36 Months' },
        { bank: 'Kotak', amount: formatINR(requestedAmount), interest: '10.0%', tenure: '60 Months' }
    ];

    if (step === 8) {
        return (
            <div className="loan-app-container" style={{ textAlign: 'center', padding: '60px' }}>
                <div style={{ fontSize: '4rem', marginBottom: '20px' }}>🎉</div>
                <h2 style={{ color: '#1e293b' }}>Money Disbursed Successfully!</h2>
                <p style={{ color: '#64748b' }}>Your loan amount of {selectedOffer?.amount} has been credited to your account. Redirecting to dashboard...</p>
            </div>
        );
    }

    return (
        <div className="loan-app-container">
            <div className="loan-app-header">
                <h2>
                    {step === 1 ? 'Fetching Details...' :
                        step === 2 ? 'Select Your Offer' :
                            step === 3 ? 'Disbursement Bank' :
                                step === 4 ? 'Complete Verification' :
                                    step === 5 ? 'Penny Drop Verification' :
                                        step === 6 ? 'Identity Verification' : 'Disburse Funds'}
                </h2>
                <div className="progress-bar">
                    <div className="progress-fill" style={{ width: `${(step / 7) * 100}%` }}></div>
                </div>
            </div>

            {step === 1 && (
                <div className="fetching-state">
                    {loading ? (
                        <div className="spinner"></div>
                    ) : (
                        <div className="user-details-grid">
                            <div className="detail-card">
                                <label>Full Name</label>
                                <strong>{fetchedData?.name}</strong>
                            </div>
                            <div className="detail-card">
                                <label>Mobile Number</label>
                                <strong>{fetchedData?.mobile}</strong>
                            </div>
                            <div className="detail-card">
                                <label>PAN Number</label>
                                <strong>{fetchedData?.pan}</strong>
                            </div>
                            <div className="detail-card" style={{ background: '#fff7ed', borderColor: '#fed7aa' }}>
                                <label style={{ color: '#ea580c' }}>Requested Amount</label>
                                <strong style={{ color: '#c2410c' }}>{formatINR(requestedAmount)}</strong>
                            </div>
                            <div className="detail-card" style={{ gridColumn: '1 / -1', background: '#ecfdf5', borderColor: '#10b981' }}>
                                <label style={{ color: '#047857' }}>CIBIL Score</label>
                                <strong style={{ color: '#065f46', fontSize: '1.5rem' }}>{fetchedData?.cibil}</strong>
                            </div>
                            <button className="action-btn" onClick={() => setStep(2)}>View Offers →</button>
                        </div>
                    )}
                </div>
            )}

            {step === 2 && (
                <div className="offers-grid">
                    {offers.map((offer, index) => (
                        <div className="offer-card" key={index} onClick={() => handleSelectOffer(offer)}>
                            <div className="bank-info">
                                <h3>{offer.bank}</h3>
                                <div className="loan-specs">
                                    <span>{offer.amount}</span>
                                    <span>{offer.interest}</span>
                                    <span>{offer.tenure}</span>
                                </div>
                            </div>
                            <button className="select-btn">Select</button>
                        </div>
                    ))}
                </div>
            )}

            {step === 3 && (
                <div className="bank-details-section">
                    <div className="selected-bank-card">
                        <label>Selected Lending Partner</label>
                        <h3>{selectedOffer?.bank}</h3>
                    </div>
                    <form className="bank-form" onSubmit={handleBankDetailsSubmit}>
                        <div className="form-group">
                            <label htmlFor="accountNumber">Account Number</label>
                            <input
                                type="text"
                                id="accountNumber"
                                placeholder="Enter your bank account number"
                                value={bankDetails.accountNumber}
                                onChange={(e) => setBankDetails({ ...bankDetails, accountNumber: e.target.value.replace(/\D/g, '') })}
                                required
                            />
                        </div>
                        <div className="form-group">
                            <label htmlFor="ifscCode">IFSC Code</label>
                            <input
                                type="text"
                                id="ifscCode"
                                placeholder="e.g. HDFC0001234"
                                value={bankDetails.ifscCode}
                                onChange={(e) => setBankDetails({ ...bankDetails, ifscCode: e.target.value.toUpperCase().slice(0, 11) })}
                                required
                            />
                        </div>
                        <button type="submit" className="action-btn">Next Step: Verification →</button>
                        <button type="button" className="back-btn" onClick={() => setStep(2)}>Change Bank</button>
                    </form>
                </div>
            )}

            {step === 4 && (
                <div className="kyc-section">
                    <div className="live-photo-container">
                        {livePhoto ? (
                            <img src={livePhoto} alt="Captured" className="camera-feed" />
                        ) : (
                            <>
                                <video ref={videoRef} autoPlay playsInline className="camera-feed"></video>
                                <button className="capture-btn" onClick={handleCapture}></button>
                            </>
                        )}
                    </div>

                    <div style={{ display: 'flex', gap: '15px' }}>
                        <button className="secondary-btn" onClick={() => setStep(3)} style={{ flex: 0.3 }}>Back</button>
                        <button className="action-btn" onClick={handleSelfieSubmit} disabled={!livePhoto} style={{ flex: 1, marginTop: 0 }}>
                            Verify Selfie →
                        </button>
                    </div>
                </div>
            )}

            {step === 5 && (
                <div className="penny-drop-section" style={{ textAlign: 'center', padding: '40px 0' }}>
                    <div className="spinner" style={{ margin: '0 auto 30px', width: '60px', height: '60px', borderWidth: '5px' }}></div>
                    <h3>Penny Drop Verification</h3>
                    <p style={{ color: '#64748b', maxWidth: '400px', margin: '15px auto' }}>
                        We are transferring ₹1 to <strong>{bankDetails.accountNumber.slice(-4).padStart(bankDetails.accountNumber.length, 'X')}</strong> to verify your account.
                    </p>
                    <div className="verification-steps">
                        <div className="v-step active">Checking Bank Status...</div>
                        <div className="v-step">Initiating ₹1 Transfer...</div>
                        <div className="v-step">Verifying Account Name...</div>
                    </div>
                </div>
            )}

            {step === 6 && (
                <div className="aadhaar-section" style={{ textAlign: 'center' }}>
                    <div className="aadhaar-hero" style={{ background: '#f8fafc', padding: '30px', borderRadius: '24px', marginBottom: '30px', border: '2px solid #e2e8f0' }}>
                        <div style={{ fontSize: '3rem', marginBottom: '15px' }}>🆔</div>
                        <h3 style={{ fontSize: '1.5rem', color: '#1e293b' }}>Identity Verification</h3>
                        <p style={{ color: '#64748b', marginBottom: '25px' }}>
                            To proceed with your pre-approved loan, please enter your 12-digit Aadhaar number.
                        </p>

                        <form onSubmit={handleAadhaarSubmit}>
                            <div className="form-group" style={{ textAlign: 'left' }}>
                                <label htmlFor="finalAadhaar">Aadhaar Number (12 Digits)</label>
                                <input
                                    type="text"
                                    id="finalAadhaar"
                                    placeholder="XXXX XXXX XXXX"
                                    value={aadhaarNumber}
                                    onChange={(e) => setAadhaarNumber(e.target.value.replace(/\D/g, '').slice(0, 12))}
                                    required
                                    style={{ letterSpacing: '2px', fontSize: '1.2rem', textAlign: 'center' }}
                                />
                            </div>
                            <button
                                type="submit"
                                className="action-btn"
                                style={{ width: '100%', padding: '18px', fontSize: '1.1rem', marginTop: '20px' }}
                                disabled={loading}
                            >
                                {loading ? 'Verifying Aadhaar...' : 'Verify \u0026 Proceed →'}
                            </button>
                        </form>
                    </div>
                </div>
            )}

            {step === 7 && (
                <div className="disbursement-section" style={{ textAlign: 'center' }}>
                    <div className="disbursement-hero" style={{ background: '#f8fafc', padding: '30px', borderRadius: '24px', marginBottom: '30px', border: '2px dashed #e2e8f0' }}>
                        <div style={{ fontSize: '3rem', marginBottom: '15px' }}>💸</div>
                        <h3 style={{ fontSize: '1.5rem', color: '#1e293b' }}>Ready for Disbursement</h3>
                        <p style={{ color: '#64748b' }}>Your account has been verified successfully.</p>

                        <div style={{ margin: '25px 0', borderTop: '1px solid #e2e8f0', paddingTop: '20px' }}>
                            <small style={{ color: '#94a3b8', textTransform: 'uppercase', letterSpacing: '1px' }}>Total Amount to be Disbursed</small>
                            <div style={{ fontSize: '2.5rem', fontWeight: '800', color: '#10b981', marginTop: '5px' }}>{selectedOffer?.amount}</div>
                        </div>

                        <div style={{ background: 'white', padding: '15px', borderRadius: '16px', textAlign: 'left', border: '1px solid #e2e8f0' }}>
                            <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: '8px' }}>
                                <span style={{ color: '#64748b' }}>Bank</span>
                                <strong style={{ color: '#1e293b' }}>{selectedOffer?.bank}</strong>
                            </div>
                            <div style={{ display: 'flex', justifyContent: 'space-between' }}>
                                <span style={{ color: '#64748b' }}>Account</span>
                                <strong style={{ color: '#1e293b' }}>{bankDetails.accountNumber.slice(-4).padStart(12, 'X')}</strong>
                            </div>
                        </div>
                    </div>

                    <button
                        className="action-btn"
                        onClick={handleDisburse}
                        style={{ width: '100%', padding: '20px', fontSize: '1.2rem', background: '#10b981' }}
                        disabled={loading}
                    >
                        {loading ? 'Processing Disbursal...' : 'Disburse All Amount Now →'}
                    </button>
                    <p style={{ marginTop: '15px', color: '#94a3b8', fontSize: '0.9rem' }}>
                        Clicking above will initiate the instant transfer to your bank account.
                    </p>
                </div>
            )}
        </div>
    );
}

export default LoanApplication;
