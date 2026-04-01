import { useEffect, useRef, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';

const INACTIVITY_LIMIT = 7 * 60 * 1000; // 7 minutes in milliseconds
const PUBLIC_PATHS = new Set(['/', '/login', '/check-eligibility', '/payment-success', '/payment-failure']);

const SessionManager = () => {
    const navigate = useNavigate();
    const location = useLocation();
    const timerRef = useRef(null);

    const handleLogout = useCallback(() => {
        localStorage.removeItem('user');
        localStorage.removeItem('token');
        sessionStorage.clear();
        navigate('/login', { replace: true });
    }, [navigate]);

    const resetTimer = useCallback(() => {
        if (timerRef.current) clearTimeout(timerRef.current);

        if (PUBLIC_PATHS.has(location.pathname)) return;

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
            'click',
            'keydown'
        ];

        const handleInteraction = () => resetTimer();
        const handleVisibilityChange = () => {
            if (document.hidden) return;
            resetTimer();
        };

        resetTimer();

        events.forEach(event => {
            window.addEventListener(event, handleInteraction);
        });
        document.addEventListener('visibilitychange', handleVisibilityChange);

        return () => {
            if (timerRef.current) clearTimeout(timerRef.current);
            events.forEach(event => {
                window.removeEventListener(event, handleInteraction);
            });
            document.removeEventListener('visibilitychange', handleVisibilityChange);
        };
    }, [resetTimer]);

    return null;
};

export default SessionManager;
