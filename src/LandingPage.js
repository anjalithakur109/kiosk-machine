import React from 'react';
import './App.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png';
import slide3 from './assets/slide3.png';
import slide5 from './assets/slide5.png';
import { useNavigate } from 'react-router-dom';

const slides = [
  {
    image: slide3,
    text: "Instant Loans for Salaried Professionals"
  },
  {
    image: process.env.PUBLIC_URL + '/image3_corporate_final.png',
    text: "Zero Paperwork for Salaried Employees"
  },
  {
    image: slide5, // Salaryman
    text: "Salary Credited? Get a Top-up instantly!"
  },
  {
    image: slide1, // Office Woman
    text: "Upgrade Your Lifestyle Today"
  },
  {
    image: process.env.PUBLIC_URL + '/travling.jpg',
    text: "Salary khatam ho gayi,Pahado pe jana hai \n Apply now"
  },
  {
    image: process.env.PUBLIC_URL + '/indian_parents.png',
    text: "Salary khatam ho gayi! \n Mummy papa ko anniversary gift Dena hai? \n Apply now"
  },
  {
    image: process.env.PUBLIC_URL + '/Dating+blog.webp',
    text: "Salary khatam ho gayi! \n Date pe jana hai \n Apply now"
  },
  {
    image: process.env.PUBLIC_URL + '/birthday%20.jpg',
    text: "Apke bacche ka birthday hai \n Salary khatam ho gayi \n Apply now"
  },
  {
    image: process.env.PUBLIC_URL + '/school.jpg',
    text: "Bacche ki school fees bharni hai? \n Salary khatam ho gayi \n Apply now"
  },
  {
    image: process.env.PUBLIC_URL + '/hospital.jpg',
    text: "Medical Emergency? \n We are here to help \n Apply now"
  }
];

function LandingPage() {
  const navigate = useNavigate();

  const handleApplyNow = () => {
    navigate('/login');
  };



  return (
    <div className="kiosk-container">
      {/* Top Half: Carousel */}
      <div className="kiosk-top">
        <Carousel slides={slides} interval={4000} />
      </div>

      {/* Bottom Half: Action Area */}
      <div className="kiosk-bottom">
        <div className="hero-card">
          <h1>Instant Loans for Salaried Professionals</h1>
          <p className="subtitle">
            Zero Paperwork. 100% Digital.
          </p>

          <div className="steps" role="list">
            <div className="step" role="listitem">
              <span className="step-number">1</span>
              <div>
                <p>Verify Mobile</p>
                <small>Link your salary account</small>
              </div>
            </div>
            <div className="step" role="listitem">
              <span className="step-number">2</span>
              <div>
                <p>e-KYC</p>
                <small>Aadhaar & PAN check</small>
              </div>
            </div>
            <div className="step" role="listitem">
              <span className="step-number">3</span>
              <div>
                <p>Disbursal</p>
                <small>Money in your bank</small>
              </div>
            </div>
          </div>

          <div className="action-group">
            <button type="button" className="primary-btn" onClick={handleApplyNow}>APPLY NOW</button>
            <button type="button" className="secondary-btn" onClick={() => navigate('/check-credit-score')}>CHECK CREDIT SCORE</button>
          </div>

          <div style={{ marginTop: '20px', textAlign: 'center' }}>
            <a href="https://example.com" target="_blank" rel="noopener noreferrer" style={{ color: '#94a3b8', fontSize: '1.2rem', textDecoration: 'none', borderBottom: '1px solid #94a3b8' }}>Check our Website</a>
          </div>

          <p className="footer-note">Designed for Salaried Professionals</p>
        </div>
      </div>
    </div>
  );
}

export default LandingPage;
