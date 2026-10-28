import React, { useState } from 'react';
import './KioskSetup.css';
import { useNavigate } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';
import { FullPageLoader, withRouteLoaderState } from './navigationLoader';

const KioskSetup = () => {
    const navigate = useNavigate();
    const [step, setStep] = useState(1); // 1: Login, 2: OTP, 3: Kiosk Info
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const [setupData, setSetupData] = useState({
        username: '',
        password: '',
        mobile: '',
        otp: '',
        kioskId: '',
        city: '',
        state: '',
        landmark: '',
        coordinates: ''
    });


    const handleInputChange = (e) => {
        const { name, value } = e.target;
        setSetupData(prev => ({ ...prev, [name]: value }));
    };

    const handleAdminLogin = async (e) => {
        e.preventDefault();
        setLoading(true);
        setError('');
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/admin/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    username: setupData.username,
                    password: setupData.password
                })
            });
            const data = await response.json();
            if (data.success) {
                setSetupData(prev => ({ ...prev, mobile: data.mobile }));
                // Store Admin Session Info (Role, Name) temporarily for the setup session
                localStorage.setItem('admin_role', data.role);
                localStorage.setItem('admin_user', data.username);

                // Trigger OTP send only after the admin credentials are valid.
                const otpResponse = await fetch(`${baseUrl}/api/send-otp`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ mobile: data.mobile, purpose: 'login' })
                });
                const otpData = await otpResponse.json();
                if (!otpResponse.ok || !otpData.success) {
                    setError(otpData.message || 'Unable to send OTP. Please try again.');
                    return;
                }
                setStep(2);
            } else {
                setError(data.message || 'Login failed');
            }
        } catch (err) {
            setError('Server connection failed');
        } finally {
            setLoading(false);
        }
    };

    const handleVerifyOtp = async (e) => {
        e.preventDefault();
        const otp = String(setupData.otp || '').trim();
        if (!/^\d{4}$/.test(otp)) {
            setError('Please enter a valid 4-digit OTP');
            return;
        }

        setLoading(true);
        setError('');
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/verify-otp`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ mobile: setupData.mobile, otp, purpose: 'kiosk_setup' })
            });
            const data = await response.json();
            if (!response.ok || !data.success) {
                setError(data.message || 'OTP verification failed. Please try again.');
                return;
            }
            setStep(3);
        } catch (err) {
            setError('Unable to verify OTP. Please check your connection and try again.');
        } finally {
            setLoading(false);
        }
    };

    const captureLocation = () => {
        if (navigator.geolocation) {
            navigator.geolocation.getCurrentPosition(
                (position) => {
                    const coords = `${position.coords.latitude}, ${position.coords.longitude}`;
                    setSetupData(prev => ({ ...prev, coordinates: coords }));
                },
                (err) => {
                    setError('Location permission denied');
                }
            );
        }
    };

    const handleKioskRegister = async (e) => {
        e.preventDefault();
        setLoading(true);
        let keepLoading = false;
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/kiosk/setup`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(setupData)
            });
            const data = await response.json();
            if (data.success) {
                // Save to localStorage so App knows this Kiosk ID
                localStorage.setItem('kiosk_initialized', 'true');
                localStorage.setItem('kiosk_id', setupData.kioskId);
                localStorage.setItem('kiosk_coordinates', setupData.coordinates || '');
                localStorage.setItem('kiosk_city', setupData.city || '');
                localStorage.setItem('kiosk_state', setupData.state || '');
                localStorage.setItem('kiosk_landmark', setupData.landmark || '');
                alert('Kiosk Setup Complete!');
                keepLoading = true;
                navigate('/', {
                    state: withRouteLoaderState({}, 'Opening start page...')
                });
            } else {
                setError(data.message || 'Setup failed');
            }
        } catch (err) {
            setError('Server connection failed');
        } finally {
            if (!keepLoading) {
                setLoading(false);
            }
        }
    };

    return (
        <div className="setup-container">
            {loading && (
                <FullPageLoader message="Please wait while we process your request..." />
            )}
            <div className="setup-card">
                {step === 1 && (
                    <div className="setup-welcome">
                        <h2>Kiosk Setup</h2>
                        <p>Authorized personnel only. Please login to initialize this station.</p>
                        <form className="setup-form" onSubmit={handleAdminLogin}>
                            <div className="form-group">
                                <label>Username</label>
                                <input
                                    type="text"
                                    className="setup-input"
                                    name="username"
                                    value={setupData.username}
                                    onChange={handleInputChange}
                                    placeholder="Enter admin username"
                                    required
                                />
                            </div>
                            <div className="form-group">
                                <label>Password</label>
                                <input
                                    type="password"
                                    className="setup-input"
                                    name="password"
                                    value={setupData.password}
                                    onChange={handleInputChange}
                                    placeholder="••••••••"
                                    required
                                />
                            </div>
                            {error && <div style={{ color: '#ef4444', textAlign: 'center' }}>{error}</div>}
                            <button type="submit" className="setup-btn" disabled={loading}>
                                {loading ? 'Checking...' : 'Login & Send OTP'}
                            </button>
                        </form>
                    </div>
                )}

                {step === 2 && (
                    <div className="setup-otp">
                        <h2>Verify Mobile</h2>
                        <p>An OTP has been sent to your registered mobile: <strong>+91 {setupData.mobile}</strong></p>
                        <form className="setup-form" onSubmit={handleVerifyOtp}>
                            <div className="form-group">
                                <label>OTP</label>
                                <input
                                    type="text"
                                    className="setup-input"
                                    name="otp"
                                    value={setupData.otp}
                                    onChange={(e) => setSetupData((prev) => ({ ...prev, otp: e.target.value.replace(/\D/g, '').slice(0, 4) }))}
                                    placeholder="1234"
                                    maxLength="4"
                                    style={{ textAlign: 'center', letterSpacing: '10px', fontSize: '2rem' }}
                                    required
                                />
                            </div>
                            {error && <div style={{ color: '#ef4444', textAlign: 'center' }}>{error}</div>}
                            <button type="submit" className="setup-btn" disabled={loading}>
                                Verify & Continue
                            </button>
                        </form>
                    </div>
                )}

                {step === 3 && (
                    <div className="setup-info">
                        <h2>Station Details</h2>
                        <p>Step 3: Register this Kiosk in the system</p>
                        <form className="setup-form" onSubmit={handleKioskRegister}>
                            <div className="form-group">
                                <label>Kiosk ID (Unique Name)</label>
                                <input type="text" className="setup-input" name="kioskId" value={setupData.kioskId} onChange={handleInputChange} placeholder="e.g. KSK-MUM-01" required />
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '15px' }}>
                                <div className="form-group">
                                    <label>City</label>
                                    <input type="text" className="setup-input" name="city" value={setupData.city} onChange={handleInputChange} placeholder="Mumbai" required />
                                </div>
                                <div className="form-group">
                                    <label>State</label>
                                    <input type="text" className="setup-input" name="state" value={setupData.state} onChange={handleInputChange} placeholder="Maharashtra" required />
                                </div>
                            </div>
                            <div className="form-group">
                                <label>Landmark / Location</label>
                                <input type="text" className="setup-input" name="landmark" value={setupData.landmark} onChange={handleInputChange} placeholder="e.g. Phoenix Mall, Ground Floor" required />
                            </div>

                            <div className="location-box">
                                <button type="button" className="loc-btn" onClick={captureLocation}>
                                    📍 {setupData.coordinates ? 'Coordinates Captured' : 'Auto-Capture Location'}
                                </button>
                                {setupData.coordinates && (
                                    <div style={{ fontSize: '0.8rem', color: '#10b981', textAlign: 'center' }}>
                                        Registered at: {setupData.coordinates}
                                    </div>
                                )}
                            </div>

                            {error && <div style={{ color: '#ef4444', textAlign: 'center' }}>{error}</div>}
                            <button type="submit" className="setup-btn" disabled={loading || !setupData.coordinates}>
                                {loading ? 'Registering...' : 'Finalize & Start Kiosk'}
                            </button>
                        </form>
                    </div>
                )}
            </div>
        </div>
    );
};

export default KioskSetup;
