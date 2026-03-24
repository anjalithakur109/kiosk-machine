import React from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import LandingPage from './LandingPage';
import LoginPage from './LoginPage';
import EligibilityPage from './EligibilityPage';
import Dashboard from './Dashboard';
import LoanApplication from './LoanApplication';
import TroubleLoginPage from './TroubleLoginPage';
import ESignPage from './ESignPage';
import PaymentSuccess from './PaymentSuccess';
import PaymentFailure from './PaymentFailure';
import SessionManager from './SessionManager';
import ErrorBoundary from './ErrorBoundary';
import ProtectedRoute from './ProtectedRoute';
import KioskHeartbeat from './KioskHeartbeat';
import VirtualKeyboard from './VirtualKeyboard';
import { LanguageProvider } from './languageContext';
import './App.css';

function App() {
  return (
    <ErrorBoundary>
      <LanguageProvider>
        <Router>
          <SessionManager />
          <KioskHeartbeat />
          <VirtualKeyboard />
          <Routes>
            <Route path="/" element={<LandingPage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/check-eligibility" element={<EligibilityPage />} />
            <Route path="/dashboard" element={<ProtectedRoute><Dashboard /></ProtectedRoute>} />
            <Route path="/apply-loan" element={<ProtectedRoute><LoanApplication /></ProtectedRoute>} />
            <Route path="/esign" element={<ProtectedRoute><ESignPage /></ProtectedRoute>} />
            <Route path="/payment-success" element={<PaymentSuccess />} />
            <Route path="/payment-failure" element={<PaymentFailure />} />
            <Route path="/trouble-login" element={<TroubleLoginPage />} />
          </Routes>
        </Router>
      </LanguageProvider>
    </ErrorBoundary>
  );
}

export default App;
