import React, { useState, useEffect, useRef } from 'react';
import './LoanApplication.css';
import { useNavigate, useLocation } from 'react-router-dom';
import KioskConfig from './KioskConfig';

function LoanApplication() {
    const navigate = useNavigate();
    const location = useLocation();
    const requestedAmount = location.state?.requestedAmount || 500000;

    const [step, setStep] = useState(1);
    const [loading, setLoading] = useState(false);
    const [livePhoto, setLivePhoto] = useState(null);
    const [fetchedData, setFetchedData] = useState(null);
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
                    aadhaar: 'XXXX XXXX 1234',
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

    const handleSubmit = async () => {
        const payload = {
            userId: 1,
            kioskId: KioskConfig.KIOSK_ID,
            amount: selectedOffer?.amount,
            bankName: selectedOffer?.bank,
            accountNumber: bankDetails.accountNumber,
            ifsc: bankDetails.ifscCode
        };
        console.log("Submitting Loan Application:", payload);
        setStep(5);
        setTimeout(() => navigate('/dashboard'), 3000);
    };

    const formatINR = (amt) => `₹${Number(amt).toLocaleString('en-IN')}`;

    const offers = [
        { bank: 'HDFC Bank', amount: formatINR(requestedAmount), interest: '10.5%', tenure: '60 Months' },
        { bank: 'ICICI Bank', amount: formatINR(requestedAmount * 0.9), interest: '10.2%', tenure: '48 Months' },
        { bank: 'SBI', amount: formatINR(requestedAmount), interest: '9.8%', tenure: '72 Months' },
        { bank: 'Axis Bank', amount: formatINR(requestedAmount * 0.95), interest: '11.0%', tenure: '36 Months' },
        { bank: 'Kotak', amount: formatINR(requestedAmount), interest: '10.0%', tenure: '60 Months' }
    ];

    if (step === 5) {
        return (
            <div className="loan-app-container" style={{ textAlign: 'center', padding: '60px' }}>
                <div style={{ fontSize: '4rem', marginBottom: '20px' }}>🎉</div>
                <h2 style={{ color: '#1e293b' }}>Application Submitted!</h2>
                <p style={{ color: '#64748b' }}>Your loan is being processed. Redirecting to dashboard...</p>
            </div>
        );
    }

    return (
        <div className="loan-app-container">
            <div className="loan-app-header">
                <h2>
                    {step === 1 ? 'Fetching Details...' :
                        step === 2 ? 'Select Your Offer' :
                            step === 3 ? 'Disbursement Bank' : 'Complete Verification'}
                </h2>
                <div className="progress-bar">
                    <div className="progress-fill" style={{ width: `${(step / 4) * 100}%` }}></div>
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
                                <label>Aadhaar Number</label>
                                <strong>{fetchedData?.aadhaar}</strong>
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
                        <button className="action-btn" onClick={handleSubmit} disabled={!livePhoto} style={{ flex: 1, marginTop: 0 }}>
                            Submit Application
                        </button>
                    </div>
                </div>
            )}
        </div>
    );
}

export default LoanApplication;
