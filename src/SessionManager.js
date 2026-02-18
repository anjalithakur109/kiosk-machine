import { useEffect, useRef, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';

const INACTIVITY_LIMIT = 3 * 60 * 1000; // 3 minutes in milliseconds

const SessionManager = () => {
    const navigate = useNavigate();
    const location = useLocation();
    const timerRef = useRef(null);

    const handleLogout = useCallback(() => {
        navigate('/');
    }, [navigate]);

    const resetTimer = useCallback(() => {
        if (timerRef.current) clearTimeout(timerRef.current);

        // Don't start timer on the landing page
        if (location.pathname === '/') return;

        timerRef.current = setTimeout(() => {
            handleLogout();
        }, INACTIVITY_LIMIT);
    }, [location.pathname, handleLogout]);

    useEffect(() => {
        const events = [
            'mousedown',
            'mousemove',
            'keypress',
            'scroll',
            'touchstart',
            'click'
        ];

        const handleInteraction = () => resetTimer();

        // Initialize timer
        resetTimer();

        // Add event listeners
        events.forEach(event => {
            window.addEventListener(event, handleInteraction);
        });

        // Cleanup
        return () => {
            if (timerRef.current) clearTimeout(timerRef.current);
            events.forEach(event => {
                window.removeEventListener(event, handleInteraction);
            });
        };
    }, [resetTimer]); // Reset when path changes

    return null; // This component doesn't render anything
};

export default SessionManager;
