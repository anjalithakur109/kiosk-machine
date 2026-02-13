import React, { useState, useEffect, useRef } from 'react';
import './LoanApplication.css';
import { useNavigate } from 'react-router-dom';
import KioskConfig from './KioskConfig';

function LoanApplication() {
    const navigate = useNavigate();
    const [step, setStep] = useState(1);
    const [loading, setLoading] = useState(false);
    const [livePhoto, setLivePhoto] = useState(null);
    const [fetchedData, setFetchedData] = useState(null);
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
        if (step === 3 && videoRef.current) {
            navigator.mediaDevices.getUserMedia({ video: true })
                .then(stream => {
                    videoRef.current.srcObject = stream;
                })
                .catch(err => console.error("Camera Error:", err));
        }
    }, [step]);

    const handleSelectOffer = (offer) => {
        setStep(3);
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
        // Example API call readiness:
        const payload = {
            userId: 1, // Mock user ID
            kioskId: KioskConfig.KIOSK_ID, // Send Kiosk ID
            amount: 500000, // Mock selected amount, should come from state
            interest: 10.5,
            tenure: 60,
            bankName: "HDFC Bank"
        };
        console.log("Submitting Loan Application:", payload);

        // TODO: Call fetch('/api/apply-loan', ...)

        setStep(4);
        setTimeout(() => navigate('/dashboard'), 3000);
    };

    const offers = [
        { bank: 'HDFC Bank', amount: '₹5,00,000', interest: '10.5%', tenure: '60 Months' },
        { bank: 'ICICI Bank', amount: '₹4,50,000', interest: '10.2%', tenure: '48 Months' },
        { bank: 'SBI', amount: '₹5,20,000', interest: '9.8%', tenure: '72 Months' },
        { bank: 'Axis Bank', amount: '₹4,80,000', interest: '11.0%', tenure: '36 Months' },
        { bank: 'Kotak', amount: '₹5,00,000', interest: '10.0%', tenure: '60 Months' }
    ];

    if (step === 4) {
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
                <h2>{step === 1 ? 'Fetching Details...' : step === 2 ? 'Select Your Offer' : 'Complete Verification'}</h2>
                <div className="progress-bar">
                    <div className="progress-fill" style={{ width: `${(step / 3) * 100}%` }}></div>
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

                    <div className="doc-uploads">
                        <div className="upload-box" onClick={() => document.getElementById('salary-upload').click()}>
                            <p>📄 Upload Last 3 Months Salary Slips</p>
                            <small>(PDF or Images allowed)</small>
                            <input type="file" id="salary-upload" hidden multiple accept="image/*,application/pdf" />
                        </div>
                    </div>

                    <button className="action-btn" onClick={handleSubmit} disabled={!livePhoto}>
                        Submit Application
                    </button>
                </div>
            )}
        </div>
    );
}

export default LoanApplication;
