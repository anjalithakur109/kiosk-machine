import React from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import LandingPage from './LandingPage';
import LoginPage from './LoginPage';
import EligibilityPage from './EligibilityPage';
import Dashboard from './Dashboard';
import LoanApplication from './LoanApplication';
import TroubleLoginPage from './TroubleLoginPage';
import SessionManager from './SessionManager';
import ErrorBoundary from './ErrorBoundary';

import VirtualKeyboard from './VirtualKeyboard';
import './App.css';


import KioskSetup from './KioskSetup';
import AdminDashboard from './AdminDashboard';

function App() {
  return (
    <ErrorBoundary>
      <Router>
        <SessionManager />
        <VirtualKeyboard />
        <Routes>

        <Route path="/" element={<LandingPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/check-eligibility" element={<EligibilityPage />} />

        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/apply-loan" element={<LoanApplication />} />
        <Route path="/trouble-login" element={<TroubleLoginPage />} />
        <Route path="/kiosk-setup" element={<KioskSetup />} />

        {/* Single Admin Route */}
        <Route path="/admin" element={<AdminDashboard />} />
        </Routes>
      </Router>
    </ErrorBoundary>
  );
}

export default App;
