import React, { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import './AdminLogin.css';

const AdminLogin = ({ onLoginSuccess }) => {
    const navigate = useNavigate();
    const [credentials, setCredentials] = useState({ username: '', password: '' });
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');

    const baseUrl = process.env.REACT_APP_API_BASE_URL || (window.location.hostname === 'localhost' ? 'http://localhost:5001' : '');

    const handleLogin = async (e) => {
        e.preventDefault();
        setLoading(true);
        setError('');

        try {
            const response = await fetch(`${baseUrl}/api/admin/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(credentials)
            });

            const data = await response.json();

            if (data.success) {
                // Store Admin Session
                localStorage.setItem('admin_token', 'dummy_token_' + Date.now()); // In real app, use JWT
                localStorage.setItem('admin_role', data.role);
                localStorage.setItem('admin_user', data.username);
                localStorage.setItem('admin_permissions', JSON.stringify(data.permissions || {}));

                if (onLoginSuccess) onLoginSuccess();
                // Redirect directly to dashboard
                // (Optionally, if you want OTP for every login, you can route to an OTP step first)
                navigate('/admin');
            } else {
                setError(data.message || 'Invalid username or password');
            }
        } catch (err) {
            setError('Server connection error. Please try again.');
        } finally {
            setLoading(false);
        }
    };

    return (
        <div className="admin-login-container">
            <div className="login-glass-card">
                <div className="admin-login-logo">R</div>
                <h2>Admin Login</h2>
                <p>Welcome back! Access the management cluster.</p>

                <form className="admin-login-form" onSubmit={handleLogin}>
                    <div className="input-group">
                        <label className="input-label">Username</label>
                        <input
                            type="text"
                            className="admin-login-input"
                            placeholder="Enter your username"
                            value={credentials.username}
                            onChange={(e) => setCredentials({ ...credentials, username: e.target.value })}
                            required
                        />
                    </div>

                    <div className="input-group">
                        <label className="input-label">Password</label>
                        <input
                            type="password"
                            className="admin-login-input"
                            placeholder="••••••••"
                            value={credentials.password}
                            onChange={(e) => setCredentials({ ...credentials, password: e.target.value })}
                            required
                        />
                    </div>

                    {error && <div className="login-error">⚠️ {error}</div>}

                    <button className="admin-login-btn" type="submit" disabled={loading}>
                        {loading ? 'Authenticating...' : 'Sign In'}
                    </button>
                </form>
            </div>
        </div>
    );
};

export default AdminLogin;
