import React, { useEffect, useRef, useState } from 'react';
import './App.css';
import './LandingPage.css';
import Carousel from './Carousel';
import slide1 from './assets/slide1.png';
import slide3 from './assets/slide3.png';
// import slide5 from './assets/slide5.png';
import { useNavigate } from 'react-router-dom';

// const IDLE_CAROUSEL_DELAY = 3 * 60 * 1000;
const IDLE_CAROUSEL_DELAY = 10 * 1000;

const slides = [
  { image: slide3, text: "No CIBIL Required \n Apply now" },
  { image: process.env.PUBLIC_URL + '/image3_corporate_final.png', text: "Zero Paperwork for Salaried Employees \n Apply now" },
  { image: process.env.PUBLIC_URL + '/Rahul_Sir1.png', text: "Simple Process. Quick Disbursal. Trusted by Professionals \n Apply now" },
  { image: process.env.PUBLIC_URL + '/Depresd.png', text: "Expenses More Than Salary? Get a Top-up instantly! \n Apply now" },
  { image: slide1, text: "Upgrade Your Lifestyle Today \n Apply now" },
  { image: process.env.PUBLIC_URL + '/travling.jpg', text: "Salary khatam ho gayi,Pahado pe jana hai \n Apply now" },
  { image: process.env.PUBLIC_URL + '/indian_parents.png', text: "Salary khatam ho gayi! \n Mummy papa ko anniversary gift Dena hai? \n Apply now" },
  { image: process.env.PUBLIC_URL + '/Dating+blog1.webp', text: "Salary khatam ho gayi! \n Date pe jana hai \n Apply now" },
  { image: process.env.PUBLIC_URL + '/Birthday2.png', text: "Apke bacche ka birthday hai \n Salary khatam ho gayi \n Apply now" },
  { image: process.env.PUBLIC_URL + '/school.jpg', text: "Bacche ki school fees bharni hai? \n Salary khatam ho gayi \n Apply now" },
  { image: process.env.PUBLIC_URL + '/hospital.jpg', text: "Medical Emergency? \n We are here to help \n Apply now" },
  { image: process.env.PUBLIC_URL + '/loan_rejection.png', text: "Loan Rejection se Pareshan Don't worry meri jaan? \n Apply now" },
  { image: process.env.PUBLIC_URL + '/Insurance_Due.png', text: "Insurance Premium due Pareshan Kyu? \n Apply now" }

];

// ── Spin Wheel segments ──
const SEGMENTS = [
  { label: 'Amazon\n₹1000\nVoucher', color: '#ef4444', textColor: '#fff', emoji: '💸' },
  { label: 'Flipkart\n₹1500\nVoucher', color: '#3b82f6', textColor: '#fff', emoji: '💰' },
  { label: 'Croma\n₹2000\nVoucher', color: '#10b981', textColor: '#fff', emoji: '🎉' },
  { label: '20%\nProcessing\nFee', color: '#f59e0b', textColor: '#fff', emoji: '🎁' },
];

function LandingPage() {
  const navigate = useNavigate();
  const getLandingWheelSize = () => {
    const isPortrait = window.innerHeight > window.innerWidth;
    // if (isPortrait) {
    //   return Math.max(460, Math.min(590, Math.floor(window.innerWidth * 0.84)));
    // }
    // return 460;
      if (isPortrait) {
    return Math.max(700, Math.min(900, Math.floor(window.innerWidth * 0.95)));
  }

    return 700;
  };

  // ── Spin state ──
  const canvasRef = useRef(null);
  const spinRef = useRef({ rotation: 0, rafId: null });
  const idleTimerRef = useRef(null);
  const [isSpinning, setIsSpinning] = useState(false);
  const [hasSpun, setHasSpun] = useState(false);
  const [spinResult, setSpinResult] = useState(null);
  const [showResult, setShowResult] = useState(false);
  const [wheelSize, setWheelSize] = useState(() => getLandingWheelSize());
  const [showIdleCarousel, setShowIdleCarousel] = useState(false);

  // ── Draw wheel ──
  const drawWheel = (rotation) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    const size = canvas.width;
    const cx = size / 2;
    const cy = size / 2;
    const r = cx - 6;
    const n = SEGMENTS.length;
    const arc = (2 * Math.PI) / n;

    ctx.clearRect(0, 0, size, size);

    // Outer glow ring
    ctx.save();
    ctx.shadowColor = 'rgba(249,115,22,0.6)';
    ctx.shadowBlur = 18;
    ctx.beginPath();
    ctx.arc(cx, cy, r + 2, 0, 2 * Math.PI);
    ctx.strokeStyle = 'rgba(249,115,22,0.4)';
    ctx.lineWidth = 4;
    ctx.stroke();
    ctx.restore();

    SEGMENTS.forEach((seg, i) => {
      const start = rotation + i * arc;
      const end = start + arc;
      const mid = start + arc / 2;

      // Fill
      ctx.beginPath();
      ctx.moveTo(cx, cy);
      ctx.arc(cx, cy, r, start, end);
      ctx.closePath();
      ctx.fillStyle = seg.color;
      ctx.fill();
      ctx.strokeStyle = 'rgba(255,255,255,0.55)';
      ctx.lineWidth = 2;
      ctx.stroke();

      // Label
      ctx.save();
      ctx.translate(cx + Math.cos(mid) * r * 0.60, cy + Math.sin(mid) * r * 0.60);
      ctx.rotate(mid + Math.PI / 2);
      ctx.shadowColor = 'rgba(15, 23, 42, 0.3)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      ctx.fillStyle = seg.textColor;
      ctx.strokeStyle = 'rgba(15, 23, 42, 0.22)';
      ctx.lineWidth = Math.max(2, size * 0.003);
      ctx.font = `800 ${size * 0.043}px Arial,sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      seg.label.split('\n').forEach((ln, li, arr) => {
        const y = (li - (arr.length - 1) / 2) * size * 0.05;
        ctx.strokeText(ln, 0, y);
        ctx.fillText(ln, 0, y);
      });
      ctx.restore();
    });

    // Hub
    const hub = ctx.createRadialGradient(cx, cy, 0, cx, cy, r * 0.11);
    hub.addColorStop(0, '#fff');
    hub.addColorStop(1, '#f1f5f9');
    ctx.beginPath();
    ctx.arc(cx, cy, r * 0.11, 0, 2 * Math.PI);
    ctx.fillStyle = hub;
    ctx.fill();
    ctx.strokeStyle = '#e2e8f0';
    ctx.lineWidth = 2;
    ctx.stroke();
  };

  useEffect(() => {
    const resetIdleTimer = () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      setShowIdleCarousel(false);
      idleTimerRef.current = setTimeout(() => {
        setShowIdleCarousel(true);
      }, IDLE_CAROUSEL_DELAY);
    };

    const events = ['mousedown', 'mousemove', 'keypress', 'scroll', 'touchstart', 'click'];
    events.forEach((eventName) => window.addEventListener(eventName, resetIdleTimer));
    resetIdleTimer();

    return () => {
      if (idleTimerRef.current) clearTimeout(idleTimerRef.current);
      events.forEach((eventName) => window.removeEventListener(eventName, resetIdleTimer));
    };
  }, []);

  // Draw + adaptive wheel size for portrait kiosks
  useEffect(() => {
    const handleResize = () => setWheelSize(getLandingWheelSize());
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);

  // Initial draw
  useEffect(() => {
    drawWheel(0);
    const ref = spinRef.current;
    return () => cancelAnimationFrame(ref.rafId);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wheelSize]);

  // ── Spin handler ──
  const handleSpin = () => {
    if (isSpinning || hasSpun) return;
    setIsSpinning(true);

    const n = SEGMENTS.length;
    const fullCircle = 2 * Math.PI;
    const arc = (2 * Math.PI) / n;
    const winIdx = Math.floor(Math.random() * n);
    const start = spinRef.current.rotation;
    const normalizedStart = ((start % fullCircle) + fullCircle) % fullCircle;
    const winnerCenterAtTop = -Math.PI / 2 - (winIdx * arc + arc / 2);
    const normalizedTarget = ((winnerCenterAtTop % fullCircle) + fullCircle) % fullCircle;
    const deltaToTarget = normalizedTarget - normalizedStart;
    const positiveDelta = deltaToTarget >= 0 ? deltaToTarget : deltaToTarget + fullCircle;
    // 5 full turns + exact pointer alignment at top center
    const delta = 5 * fullCircle + positiveDelta;
    const dur = 4200;
    let t0 = null;
    const easeOut = (t) => 1 - Math.pow(1 - t, 4);

    const tick = (ts) => {
      if (!t0) t0 = ts;
      const p = Math.min((ts - t0) / dur, 1);
      const angle = start + delta * easeOut(p);
      spinRef.current.rotation = angle;
      drawWheel(angle);
      if (p < 1) {
        spinRef.current.rafId = requestAnimationFrame(tick);
      } else {
        setIsSpinning(false);
        setHasSpun(true);
        const wonSegment = SEGMENTS[winIdx];
        setSpinResult(wonSegment);
        
        // Save the 20% processing fee discount reward to localStorage
        if (wonSegment.label.includes('20%') && wonSegment.label.includes('Processing\nFee')) {
          localStorage.setItem('spin_reward_20_percent_fee', 'true');
        } else {
          localStorage.removeItem('spin_reward_20_percent_fee');
        }

        setShowResult(true);
      }
    };
    spinRef.current.rafId = requestAnimationFrame(tick);
  };

  const handleApplyNow = () => navigate('/login');

  return (
    <div className="kiosk-container">
      <div className="kiosk-bottom">
        <div className="lp-inner">
          <div className="lp-cta">
            <h1>Instant Loans<br />for Salaried Professionals</h1>
            <p className="subtitle">Zero Paperwork. 100% Digital.</p>

            <button
              type="button"
              className="primary-btn landing-apply-btn"
              onClick={handleApplyNow}
            >
              APPLY NOW
            </button>

            {/* Spin Wheel */}
            <div className="lp-spin">
              <div className="lp-spin-header">
                <span className="lp-spin-badge">🎁 Lucky Draw</span>
                <p className="lp-spin-title">Spin &amp; Win!</p>
                <p className="lp-spin-sub">Win cashback, fee cuts, and surprise perks in one quick spin.</p>
              </div>

              {/* Pointer + Canvas */}
              <div className="lp-spin-arena">
                <div className="lp-spin-pointer">▼</div>
                <div className="lp-spin-spark lp-spin-spark-a" />
                <div className="lp-spin-spark lp-spin-spark-b" />
                <div className="lp-spin-spark lp-spin-spark-c" />
                <div className="lp-spin-ring">
                  <canvas
                    ref={canvasRef}
                    width={wheelSize}
                    height={wheelSize}
                    className="lp-spin-canvas"
                  />
                </div>
              </div>

              <button
                className={`lp-spin-btn${isSpinning ? ' spinning' : ''}${hasSpun ? ' spun' : ''}`}
                onClick={handleSpin}
                disabled={isSpinning || hasSpun}
              >
                <span className="lp-spin-mascot" aria-hidden="true">
                  <video
                    className="lp-spin-mascot-media"
                    src={`${process.env.PUBLIC_URL}/fox.webm`}
                    poster={`${process.env.PUBLIC_URL}/dancing-fox.png`}
                    autoPlay
                    loop
                    muted
                    playsInline
                    preload="metadata"
                    style={{
                      opacity: hasSpun ? 0.3 : 1, // Fade out after spin to avoid covering text
                      transition: 'opacity 0.5s ease'
                    }}
                  />
                </span>
                <span className="lp-spin-btn-copy">
                  {isSpinning ? 'Spinning…' : hasSpun ? 'Reward Locked In' : 'Spin Now'}
                </span>
              </button>

              {hasSpun && !showResult && spinResult && (
                <div className="lp-spin-teaser-container">
                  <p className="lp-spin-teaser">
                    You won: <strong>{spinResult.emoji} {spinResult.label.replace('\n', ' ')}</strong>
                  </p>
                  <div className="lp-fox-celebration">
                    <video
                      className="lp-fox-celebration-img"
                      src={`${process.env.PUBLIC_URL}/fox.webm`}
                      poster={`${process.env.PUBLIC_URL}/dancing-fox.png`}
                      autoPlay
                      loop
                      muted
                      playsInline
                      preload="metadata"
                    />
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      {showIdleCarousel && (
        <div className="idle-carousel-overlay" role="presentation">
          <Carousel slides={slides} interval={4000} />
        </div>
      )}

      {/* Result Modal */}
      {showResult && spinResult && (
        <div className="lp-overlay" onClick={() => setShowResult(false)}>
          <div className="lp-result-box" onClick={e => e.stopPropagation()}>
            <div className="lp-result-emoji">{spinResult.emoji}</div>
            <h2 className="lp-result-title">You Won!</h2>
            <div className="lp-result-prize" style={{ background: spinResult.color }}>
              {spinResult.label.replace('\n', ' ')}
            </div>
            <p className="lp-result-desc">
              Your reward is applied automatically.<br />Apply for a loan to redeem it!
            </p>
            <button className="lp-result-cta" onClick={() => { setShowResult(false); navigate('/login'); }}>
              Apply Now →
            </button>
            <button className="lp-result-close" onClick={() => setShowResult(false)}>
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default LandingPage;
