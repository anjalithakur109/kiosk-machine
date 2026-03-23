import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';

const ProtectedRoute = ({ children }) => {
    const location = useLocation();
    
    // Check for user existence in localStorage
    const hasUser = !!localStorage.getItem('user');

    if (!hasUser) {
        // Redirect to login if user isn't authenticated yet
        // Store the attempted URL in state so we could theoretically redirect them back after login
        return <Navigate to="/login" state={{ from: location }} replace />;
    }

    return children;
};

export default ProtectedRoute;
