import React from 'react';
import { BrowserRouter as Router, Routes, Route } from 'react-router-dom';
import LandingPage from './LandingPage';
import LoginPage from './LoginPage';
import EligibilityPage from './EligibilityPage';
import Dashboard from './Dashboard';
import LoanApplication from './LoanApplication';
import TroubleLoginPage from './TroubleLoginPage';
import CreditScorePage from './CreditScorePage';
import SessionManager from './SessionManager';
import VirtualKeyboard from './VirtualKeyboard';
import './App.css';


function App() {
  return (
    <Router>
      <SessionManager />
      <VirtualKeyboard />
      <Routes>

        <Route path="/" element={<LandingPage />} />
        <Route path="/login" element={<LoginPage />} />
        <Route path="/check-eligibility" element={<EligibilityPage />} />
        <Route path="/check-credit-score" element={<CreditScorePage />} />
        <Route path="/dashboard" element={<Dashboard />} />
        <Route path="/apply-loan" element={<LoanApplication />} />
        <Route path="/trouble-login" element={<TroubleLoginPage />} />
      </Routes>
    </Router>
  );
}

export default App;
