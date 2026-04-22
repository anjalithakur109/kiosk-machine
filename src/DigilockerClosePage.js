import React, { useEffect } from 'react';

function DigilockerClosePage() {
  useEffect(() => {
    const timer = window.setTimeout(() => {
      try {
        window.close();
      } catch (_error) {
        // Ignore close failures; the page is only a fallback landing screen.
      }
    }, 2000);

    return () => window.clearTimeout(timer);
  }, []);

  return (
    <div
      style={{
        minHeight: '100vh',
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        background: '#ffffff',
        color: '#0f172a',
        fontFamily: 'Inter, sans-serif',
        fontSize: '16px',
        padding: '24px',
        textAlign: 'center'
      }}
    >
      Closing Aadhaar verification...
    </div>
  );
}

export default DigilockerClosePage;
