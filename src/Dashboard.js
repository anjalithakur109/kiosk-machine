import React, { useState, useEffect, useRef } from 'react';
import './Dashboard.css';
import { useNavigate } from 'react-router-dom';
import { getApiBaseUrl } from './apiBaseUrl';
import { clearUserSession, fetchUserDataWithAuth } from './authSession';
import {
    getKioskRuntimeConfig,
    launchPayuInKioskWrapper,
    requestKioskAdminExit,
    subscribeToKioskSystemEvents
} from './kioskBridge';
import { useLanguage } from './languageContext';
import { getLocalizedName } from './nameLocalization';
import SupportRequestForm from './SupportRequestForm';

const formatCurrentOfferReason = (offer) => {
    const ruleCode = String(offer?.ruleCode || '').trim();
    const reason = String(offer?.reason || '').trim();
    return [ruleCode, reason].filter(Boolean).join(': ');
};

const getCreditScoreMeta = (score) => {
    const numericScore = Number(score);

    if (!Number.isFinite(numericScore) || numericScore <= 0) {
        return {
            value: '--',
            label: 'Bureau score unavailable',
            color: '#94a3b8'
        };
    }

    if (numericScore >= 750) {
        return { value: numericScore, label: 'Excellent', color: '#10b981' };
    }

    if (numericScore >= 700) {
        return { value: numericScore, label: 'Good', color: '#16a34a' };
    }

    if (numericScore >= 650) {
        return { value: numericScore, label: 'Fair', color: '#f59e0b' };
    }

    return { value: numericScore, label: 'Needs improvement', color: '#ef4444' };
};

const UiIcon = ({ name, size = 22, stroke = 'currentColor' }) => {
    const common = {
        width: size,
        height: size,
        viewBox: '0 0 24 24',
        fill: 'none',
        xmlns: 'http://www.w3.org/2000/svg',
        stroke,
        strokeWidth: '1.9',
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
        focusable: 'false'
    };

    switch (name) {
        case 'home':
            return <svg {...common}><path d="M3 10.5 12 3l9 7.5" /><path d="M5 9.5V21h14V9.5" /><path d="M9.5 21v-6h5v6" /></svg>;
        case 'loans':
            return <svg {...common}><rect x="3" y="6" width="18" height="12" rx="2.5" /><path d="M3 10.5h18" /><path d="M7 14h4" /></svg>;
        case 'payments':
            return <svg {...common}><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="M3 10h18" /><path d="M16.5 15h1" /></svg>;
        case 'profile':
            return <svg {...common}><circle cx="12" cy="8" r="4" /><path d="M5 20c.8-3.3 3.6-5 7-5s6.2 1.7 7 5" /></svg>;
        case 'settings':
            return <svg {...common}><circle cx="12" cy="12" r="3.3" /><path d="M19.4 15a1.8 1.8 0 0 0 .36 2l.05.05a2 2 0 1 1-2.83 2.83l-.05-.05a1.8 1.8 0 0 0-2-.36 1.8 1.8 0 0 0-1.1 1.64V21a2 2 0 0 1-4 0v-.07a1.8 1.8 0 0 0-1.1-1.64 1.8 1.8 0 0 0-2 .36l-.05.05a2 2 0 0 1-2.83-2.83l.05-.05a1.8 1.8 0 0 0 .36-2 1.8 1.8 0 0 0-1.64-1.1H3a2 2 0 0 1 0-4h.07a1.8 1.8 0 0 0 1.64-1.1 1.8 1.8 0 0 0-.36-2l-.05-.05A2 2 0 1 1 7.13 3.7l.05.05a1.8 1.8 0 0 0 2 .36A1.8 1.8 0 0 0 10.28 2.5V2a2 2 0 0 1 4 0v.07a1.8 1.8 0 0 0 1.1 1.64 1.8 1.8 0 0 0 2-.36l.05-.05a2 2 0 1 1 2.83 2.83l-.05.05a1.8 1.8 0 0 0-.36 2A1.8 1.8 0 0 0 21.5 10.28H22a2 2 0 0 1 0 4h-.07a1.8 1.8 0 0 0-1.64 1.1Z" /></svg>;
        case 'logout':
            return <svg {...common}><path d="M14 16 19 12 14 8" /><path d="M19 12H9" /><path d="M11 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" /></svg>;
        case 'chevron-left':
            return <svg {...common}><path d="m15 18-6-6 6-6" /></svg>;
        case 'chevron-right':
            return <svg {...common}><path d="m9 18 6-6-6-6" /></svg>;
        case 'pay':
            return <svg {...common}><rect x="3" y="6" width="18" height="12" rx="2.5" /><path d="M3 10.5h18" /><path d="M7.2 15h3.6" /></svg>;
        case 'statement':
            return <svg {...common}><path d="M14 2H7a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7Z" /><path d="M14 2v5h5" /><path d="M9 13h6" /><path d="M9 17h6" /></svg>;
        case 'support':
            return <svg {...common}><path d="M4 13a8 8 0 1 1 16 0" /><rect x="3" y="13" width="4" height="6" rx="2" /><rect x="17" y="13" width="4" height="6" rx="2" /><path d="M7 19v1a2 2 0 0 0 2 2h2" /></svg>;
        default:
            return null;
    }
};

const PAYU_POPUP_NAME = 'payuHostedCheckout';
const getAadhaarDisplayValue = (maskedUid, aadhaarLast4) => {
    const safeMaskedUid = String(maskedUid || '').trim();
    if (safeMaskedUid) return safeMaskedUid;

    const safeAadhaarLast4 = String(aadhaarLast4 || '').replace(/\D/g, '').slice(-4);
    return safeAadhaarLast4 ? `XXXX XXXX ${safeAadhaarLast4}` : '--';
};

const formatDobDisplayValue = (dob, locale = 'en-IN') => {
    if (!dob) return '--';
    const parsed = new Date(dob);
    if (Number.isNaN(parsed.getTime())) return String(dob || '--');
    return parsed.toLocaleDateString(locale, {
        day: '2-digit',
        month: 'short',
        year: 'numeric'
    });
};

const getProfileCompletionMeta = (user) => {
    const checks = [
        Boolean(String(user?.name || '').trim() && String(user?.name || '').trim().toLowerCase() !== 'user'),
        Boolean(String(user?.mobile || '').trim() && String(user?.mobile || '').trim() !== '--'),
        Boolean(String(user?.panNumber || '').trim() && String(user?.panNumber || '').trim() !== '--'),
        Boolean(String(user?.dob || '').trim()),
        Boolean(String(user?.panAddress || '').trim()),
        Boolean(String(user?.aadhaarLast4 || '').trim() || String(user?.aadhaarMaskedUid || '').trim()),
        Boolean(Number(user?.cibilScore) > 0),
        Boolean(String(user?.profilePic || '').trim())
    ];

    const completedCount = checks.filter(Boolean).length;
    const percentage = Math.round((completedCount / checks.length) * 100);

    if (percentage >= 90) {
        return { percentage, helperText: 'Profile is nearly complete' };
    }
    if (percentage >= 70) {
        return { percentage, helperText: 'KYC is in progress' };
    }
    if (percentage >= 40) {
        return { percentage, helperText: 'Basic profile is available' };
    }
    return { percentage, helperText: 'Complete more profile details' };
};

const getJourneyProgressMeta = ({ user, hasCurrentOffer, loanCount }) => {
    const hasMobile = Boolean(String(user?.mobile || '').trim() && String(user?.mobile || '').trim() !== '--');
    const hasPan = Boolean(String(user?.panNumber || '').trim() && String(user?.panNumber || '').trim() !== '--');
    const hasKyc = Boolean(String(user?.aadhaarLast4 || '').trim() || String(user?.aadhaarMaskedUid || '').trim());
    const hasDisbursedLoan = Number(loanCount || 0) > 0;

    let currentJourneyStep = 1;
    if (hasMobile) currentJourneyStep = 2;
    if (hasPan) currentJourneyStep = 3;
    if (hasKyc) currentJourneyStep = 4;
    if (hasCurrentOffer) currentJourneyStep = 5;
    if (hasDisbursedLoan) currentJourneyStep = 6;

    const journeySteps = [
        { id: 1, title: 'Mobile OTP Verified', subtitle: hasMobile ? 'Login authentication completed' : 'Verify mobile OTP to begin' },
        { id: 2, title: 'PAN Verified', subtitle: hasPan ? (user.panNumber || 'Identity verified successfully') : 'Complete PAN verification' },
        { id: 3, title: 'KYC Completion', subtitle: hasKyc ? 'Aadhaar and profile KYC completed' : 'Complete Aadhaar verification to continue' },
        { id: 4, title: 'Offer Ready', subtitle: hasCurrentOffer ? 'Eligible amount is available' : 'Offer will appear after BRE evaluation' },
        { id: 5, title: 'Loan Selection', subtitle: hasCurrentOffer ? 'Choose amount and tenure' : 'Select terms after eligibility is available' },
        { id: 6, title: 'Disbursement', subtitle: hasDisbursedLoan ? 'Loan has moved into repayment/disbursement lifecycle' : 'Amount credited to your bank account' }
    ];

    const nextMilestone = hasDisbursedLoan
        ? { title: 'Repayment Active', subtitle: 'Review due amount and repayment status' }
        : hasCurrentOffer
            ? { title: 'Loan Selection', subtitle: 'Choose amount and tenure' }
            : hasKyc
                ? { title: 'Offer Ready', subtitle: 'Final BRE eligibility is being prepared' }
                : { title: 'Complete KYC', subtitle: 'Verify Aadhaar to continue' };

    return {
        currentJourneyStep,
        totalSteps: journeySteps.length,
        journeySteps,
        nextMilestone
    };
};

const preserveFirstProfilePic = (nextUser) => {
    const existingUser = JSON.parse(localStorage.getItem('user') || '{}');
    const existingProfilePic = String(existingUser.profile_pic_url || '').trim();
    const nextProfilePic = String(nextUser?.profile_pic_url || '').trim();

    if (existingProfilePic && existingProfilePic !== nextProfilePic) {
        return { ...nextUser, profile_pic_url: existingProfilePic };
    }

    return nextUser;
};

function Dashboard() {
    const navigate = useNavigate();
    const { language } = useLanguage();
    const isHindi = language === 'hi';
    const payuPopupRef = useRef(null);
    const [confetti, setConfetti] = useState([]);
    const [user, setUser] = useState(() => {
        const storedUser = JSON.parse(localStorage.getItem('user') || '{}');
        return {
            id: storedUser.id || null,
            name: storedUser.full_name || 'User',
            mobile: storedUser.mobile_number || '--',
            loanTarget: Number(storedUser.loan_target) || 100000,
            marketingLimit: Number(storedUser.marketing_limit) || Number(storedUser.loan_target) || 100000,
            currentOfferAmount: Number(storedUser.current_offer?.offeredAmount) || 0,
            currentOfferEligible: Boolean(storedUser.current_offer?.isEligible),
            currentOfferReason: formatCurrentOfferReason(storedUser.current_offer),
            profilePic: storedUser.profile_pic_url || null,
            panNumber: storedUser.pan_number || '--',
            dob: storedUser.dob || null,
            joinedAt: storedUser.created_at || null,
            aadhaarLast4: storedUser.aadhaar_last4 || null,
            aadhaarMaskedUid: storedUser.aadhaar_verification?.maskedUid || storedUser.aadhaarMaskedUid || null,
            panAddress: storedUser.pan_address || null,
            cibilScore: storedUser.cibil_score ?? null
        };
    });

    // Fetch fresh user data on mount to ensure profile pic etc. are up to date
    useEffect(() => {
        const fetchUserData = async () => {
            if (!user.mobile || user.mobile === '--') return;
            try {
                const response = await fetchUserDataWithAuth(user.mobile);
                if (response.status === 401 || response.status === 403 || response.status === 404) {
                    clearUserSession();
                    navigate('/login', { replace: true });
                    return;
                }
                if (response.ok) {
                    const data = await response.json();
                    if (data.user) {
                        const mergedUser = preserveFirstProfilePic(data.user);
                        setUser(prev => ({
                            ...prev,
                            name: mergedUser.full_name,
                            profilePic: mergedUser.profile_pic_url,
                            panNumber: mergedUser.pan_number || '--',
                            dob: mergedUser.dob || null,
                            joinedAt: mergedUser.created_at || null,
                            loanTarget: Number(mergedUser.loan_target) || prev.loanTarget,
                            marketingLimit: Number(mergedUser.marketing_limit) || Number(mergedUser.loan_target) || prev.marketingLimit,
                            currentOfferAmount: Number(mergedUser.current_offer?.offeredAmount) || 0,
                            currentOfferEligible: Boolean(mergedUser.current_offer?.isEligible),
                            currentOfferReason: formatCurrentOfferReason(mergedUser.current_offer),
                            aadhaarLast4: mergedUser.aadhaar_last4 || null,
                            aadhaarMaskedUid: mergedUser.aadhaar_verification?.maskedUid || mergedUser.aadhaarMaskedUid || prev.aadhaarMaskedUid || null,
                            panAddress: mergedUser.pan_address || null,
                            cibilScore: mergedUser.cibil_score ?? null
                        }));
                        // Update local storage too
                        localStorage.setItem('user', JSON.stringify(mergedUser));
                    }
                }
            } catch (err) {
                console.error("Failed to fetch fresh user data:", err);
            }
        };
        fetchUserData();
    }, [navigate, user.mobile]);

    const [activeTab, setActiveTab] = useState('dashboard');
    const [isSidebarExpanded, setIsSidebarExpanded] = useState(false);
    const [showCongrats, setShowCongrats] = useState(true);
    const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
    const [showSupportModal, setShowSupportModal] = useState(false);
    const [supportToast, setSupportToast] = useState({ show: false, message: '' });
    const [kioskRuntime, setKioskRuntime] = useState({
        isElectron: false,
        adminExitConfigured: false
    });
    const [repaymentState, setRepaymentState] = useState({
        loading: false,
        initiating: '',
        loans: [],
        error: ''
    });
    const [partialPaymentInputs, setPartialPaymentInputs] = useState({});
    const creditScoreMetaBase = getCreditScoreMeta(user.cibilScore);
    const creditScoreMeta = {
        ...creditScoreMetaBase,
        label: isHindi
            ? ({
                'Bureau score unavailable': 'ब्यूरो स्कोर उपलब्ध नहीं',
                Excellent: 'उत्कृष्ट',
                Good: 'अच्छा',
                Fair: 'सामान्य',
                'Needs improvement': 'सुधार आवश्यक'
            }[creditScoreMetaBase.label] || creditScoreMetaBase.label)
            : creditScoreMetaBase.label
    };
    const hasCurrentOffer = Number(user.currentOfferAmount || 0) > 0 && user.currentOfferEligible;
    const displayedOfferAmount = hasCurrentOffer ? Number(user.currentOfferAmount || 0) : 0;
    const displayedJourneyEntryAmount = Number(user.marketingLimit || user.loanTarget || 100000) || 100000;
    const activeLoanCount = repaymentState.loans.filter((loan) => Number(loan.dueAmount || 0) > 0).length;
    const localizedUserName = getLocalizedName(user.name, language) || user.name;
    const localizedFirstName = localizedUserName.split(' ')[0] || localizedUserName;
    const profileCompletionMetaBase = getProfileCompletionMeta(user);
    const profileCompletionMeta = {
        percentage: profileCompletionMetaBase.percentage,
        helperText: isHindi
            ? ({
                'Profile is nearly complete': 'प्रोफाइल लगभग पूरी है',
                'KYC is in progress': 'केवाईसी प्रगति पर है',
                'Basic profile is available': 'बेसिक प्रोफाइल उपलब्ध है',
                'Complete more profile details': 'और प्रोफाइल विवरण पूरा करें'
            }[profileCompletionMetaBase.helperText] || profileCompletionMetaBase.helperText)
            : profileCompletionMetaBase.helperText
    };
    const journeyProgressMeta = getJourneyProgressMeta({
        user,
        hasCurrentOffer,
        loanCount: repaymentState.loans.length
    });
    const sidebarItems = [
        { key: 'dashboard', label: isHindi ? 'डैशबोर्ड' : 'Dashboard', icon: 'home' },
        { key: 'loans', label: isHindi ? 'मेरे लोन' : 'My Loans', icon: 'loans' },
        { key: 'repayment', label: isHindi ? 'रीपेमेंट सेवा' : 'Repayment Service', icon: 'payments' },
        { key: 'profile', label: isHindi ? 'प्रोफाइल' : 'Profile', icon: 'profile' },
        { key: 'settings', label: isHindi ? 'सेटिंग्स' : 'Settings', icon: 'settings' }
    ];

    useEffect(() => {
        const fetchRepayments = async () => {
            if (!user.id && (!user.mobile || user.mobile === '--')) return;
            setRepaymentState((prev) => ({ ...prev, loading: true, error: '' }));
            try {
                const baseUrl = getApiBaseUrl();
                const query = new URLSearchParams();
                if (user.id) query.set('userId', String(user.id));
                if (user.mobile && user.mobile !== '--') query.set('mobile', user.mobile);
                const response = await fetch(`${baseUrl}/api/repayments?${query.toString()}`);
                const data = await response.json();
                if (!response.ok || !data.success) {
                    throw new Error(data.message || 'Failed to load repayment data');
                }
                setRepaymentState((prev) => ({
                    ...prev,
                    loading: false,
                    loans: Array.isArray(data.loans) ? data.loans : [],
                    error: ''
                }));
            } catch (error) {
                console.error('Failed to fetch repayment data:', error);
                setRepaymentState((prev) => ({
                    ...prev,
                    loading: false,
                    loans: [],
                    error: error.message || 'Unable to load repayment data'
                }));
            }
        };
        fetchRepayments();
    }, [user.id, user.mobile]);

    useEffect(() => {
        let active = true;

        const loadKioskRuntime = async () => {
            const config = await getKioskRuntimeConfig();
            if (!active) return;
            setKioskRuntime({
                isElectron: Boolean(config?.isElectron),
                adminExitConfigured: Boolean(config?.adminExitConfigured)
            });
        };

        loadKioskRuntime();
        const unsubscribe = subscribeToKioskSystemEvents((event) => {
            if (event?.type === 'admin-exit-enabled') {
                setKioskRuntime((prev) => ({ ...prev, adminExitConfigured: true }));
            }
        });

        return () => {
            active = false;
            unsubscribe();
        };
    }, []);

    // Generate confetti particles
    useEffect(() => {

        if (showCongrats) {
            const colors = ['#f59e0b', '#fb923c', '#ef4444', '#ec4899', '#f43f5e', '#8b5cf6'];
            const pieces = Array.from({ length: 50 }).map((_, i) => ({
                id: i,
                left: Math.random() * 100,
                delay: Math.random() * 3,
                duration: 2 + Math.random() * 3,
                color: colors[Math.floor(Math.random() * colors.length)],
                rotate: Math.random() * 360
            }));
            setConfetti(pieces);

            // Auto hide confetti after 6 seconds to save performance
            const timer = setTimeout(() => setConfetti([]), 8000);
            return () => clearTimeout(timer);
        }
    }, [showCongrats]);

    const handleApplyLoan = () => {
        navigate('/apply-loan', {
            state: {
                requestedAmount: hasCurrentOffer ? displayedOfferAmount : displayedJourneyEntryAmount
            }
        });
    };

    const confirmLogout = () => {
        localStorage.removeItem('user');
        localStorage.removeItem('token');
        sessionStorage.clear();
        navigate('/login', { replace: true });
    };

    const handleLogout = () => {
        setShowLogoutConfirm(true);
    };

    const handleKioskExit = async () => {
        const result = await requestKioskAdminExit();
        if (!result?.ok && result?.reason === 'bridge-unavailable') {
            window.alert('Kiosk exit is available only in the Electron wrapper.');
            return;
        }
        if (!result?.ok && result?.reason === 'admin-password-not-configured') {
            window.alert('Set KIOSK_ADMIN_PASSWORD or KIOSK_ADMIN_PASSWORD_SHA256 before using kiosk exit.');
        }
    };

    const handleOpenSupportPopup = () => {
        setShowSupportModal(true);
    };

    const handleSupportSuccess = (message) => {
        setSupportToast({
            show: true,
            message: message || 'Your complaint has been registered.'
        });
        setShowSupportModal(false);
    };

    useEffect(() => {
        if (!supportToast.show) return undefined;
        const timer = window.setTimeout(() => {
            setSupportToast({ show: false, message: '' });
        }, 2200);
        return () => window.clearTimeout(timer);
    }, [supportToast.show]);

    const submitPaymentToPopup = (params) => {
        if (!params?.action) {
            throw new Error('Missing PayU redirect URL');
        }

        const form = document.createElement('form');
        form.method = 'POST';
        form.action = params.action;
        form.target = PAYU_POPUP_NAME;
        form.style.display = 'none';

        Object.entries(params).forEach(([key, value]) => {
            if (key === 'action') return;
            const input = document.createElement('input');
            input.type = 'hidden';
            input.name = key;
            input.value = String(value ?? '');
            form.appendChild(input);
        });

        document.body.appendChild(form);
        form.submit();
        document.body.removeChild(form);
    };

    const handlePartialPaymentChange = (loanId, value) => {
        setPartialPaymentInputs((prev) => ({
            ...prev,
            [loanId]: value
        }));
    };

    const getRequestedPaymentAmount = (loan) => {
        const rawValue = String(partialPaymentInputs[loan.loanId] || '').trim();
        if (!rawValue) return null;
        const numericValue = Number(rawValue);
        if (!Number.isFinite(numericValue) || numericValue <= 0) {
            throw new Error(isHindi ? 'कृपया मान्य भुगतान राशि दर्ज करें।' : 'Please enter a valid payment amount.');
        }
        const dueAmount = Number(loan.dueAmount || 0);
        if (numericValue > dueAmount) {
            throw new Error(isHindi ? 'आंशिक भुगतान बकाया राशि से अधिक नहीं हो सकता।' : 'Partial payment cannot exceed the outstanding amount.');
        }
        return Math.round(numericValue * 100) / 100;
    };

    const handleInitiatePayment = async (loan, options = {}) => {
        if (!loan?.loanId) return;
        const payFullDue = options.payFullDue === true;
        let requestedPaymentAmount = null;
        try {
            requestedPaymentAmount = payFullDue ? null : getRequestedPaymentAmount(loan);
        } catch (error) {
            setRepaymentState((prev) => ({
                ...prev,
                error: error.message || 'Unable to start payment'
            }));
            return;
        }
        const popupWidth = 520;
        const popupHeight = 760;
        const left = Math.max(0, Math.round((window.screen.width - popupWidth) / 2));
        const top = Math.max(0, Math.round((window.screen.height - popupHeight) / 2));
        const popupFeatures = `popup=yes,width=${popupWidth},height=${popupHeight},left=${left},top=${top},resizable=yes,scrollbars=yes`;
        let popup = payuPopupRef.current;

        if (!popup || popup.closed) {
            popup = window.open('', PAYU_POPUP_NAME, popupFeatures);
            payuPopupRef.current = popup;
        } else {
            popup.focus();
        }

        if (!popup) {
            setRepaymentState((prev) => ({
                ...prev,
                initiating: '',
                error: 'Popup was blocked. Please allow popups to continue to PayU.'
            }));
            return;
        }

        try {
            popup.document.title = isHindi ? 'PayU पर रीडायरेक्ट हो रहा है' : 'Redirecting to PayU';
            popup.document.body.innerHTML = `<div style="font-family:Inter,sans-serif;padding:24px;text-align:center;color:#0f172a;">${isHindi ? 'PayU भुगतान पेज पर रीडायरेक्ट हो रहा है...' : 'Redirecting to PayU payment page...'}</div>`;
        } catch (_error) {
            // The form target still works even after cross-origin navigation starts.
        }

        setRepaymentState((prev) => ({ ...prev, initiating: loan.loanId, error: '' }));
        try {
            const baseUrl = getApiBaseUrl();
            const response = await fetch(`${baseUrl}/api/create-payment`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                    loanId: loan.loanId,
                    userId: user.id || null,
                    mobile: user.mobile || '',
                    paymentAmount: requestedPaymentAmount
                })
            });
            const data = await response.json();
            if (!response.ok || !data.success) {
                throw new Error(data.message || 'Unable to start payment');
            }

            if (launchPayuInKioskWrapper(data)) {
                if (payuPopupRef.current && !payuPopupRef.current.closed) {
                    payuPopupRef.current.close();
                    payuPopupRef.current = null;
                }
                setRepaymentState((prev) => ({
                    ...prev,
                    initiating: ''
                }));
                return;
            }

            submitPaymentToPopup(data);
            popup.focus();

            setRepaymentState((prev) => ({
                ...prev,
                initiating: ''
            }));
            if (requestedPaymentAmount || payFullDue) {
                setPartialPaymentInputs((prev) => ({
                    ...prev,
                    [loan.loanId]: ''
                }));
            }
        } catch (error) {
            console.error('Payment initiation failed:', error);
            if (payuPopupRef.current && !payuPopupRef.current.closed) {
                payuPopupRef.current.close();
                payuPopupRef.current = null;
            }
            setRepaymentState((prev) => ({
                ...prev,
                initiating: '',
                error: error.message || 'Unable to start payment'
            }));
        }
    };

    const renderContent = () => {
        switch (activeTab) {
            case 'dashboard':
                {
                    const { currentJourneyStep, journeySteps, totalSteps, nextMilestone } = journeyProgressMeta;

                    return (
                        <>
                            <section className="dashboard-overview-grid">
                                <section className="dashboard-hero dashboard-hero-refined">
                                    <div className="hero-content">
                                        <p className="hero-kicker">{hasCurrentOffer ? 'Current Eligible Offer' : 'Pre-Qualified Journey Limit'}</p>
                                        <h1>{hasCurrentOffer ? `Up to ₹${displayedOfferAmount.toLocaleString('en-IN')}` : `Up to ₹${displayedJourneyEntryAmount.toLocaleString('en-IN')}`}</h1>
                                        <p>
                                            {hasCurrentOffer
                                                ? 'Your latest eligibility has been calculated. Continue from the next milestone or review your repayment status.'
                                                : (user.currentOfferReason || 'Start or continue the journey. Once AA is verified, we will calculate your final eligible amount using the business rule engine.')}
                                        </p>
                                        <div className="hero-cta-row">
                                            <button className="apply-btn" onClick={handleApplyLoan}>
                                                {hasCurrentOffer ? 'Continue Journey →' : 'Start / Continue Journey →'}
                                            </button>
                                            <button className="hero-ghost-btn" onClick={() => setActiveTab('profile')}>
                                                View Profile
                                            </button>
                                        </div>
                                        {!hasCurrentOffer && (
                                            <p style={{ marginTop: '12px', color: '#94a3b8', fontSize: '0.88rem' }}>
                                                Final slider amount will be updated after AA verification and BRE evaluation.
                                            </p>
                                        )}
                                    </div>
                                    <div className="hero-visual-wrap">
                                        <div className="hero-visual">₹</div>
                                        <div className="hero-pill">KYC Status: Verified</div>
                                    </div>
                                </section>

                                <aside className="journey-card">
                                    <div className="journey-head">
                                        <h3>Journey Progress</h3>
                                        <span className="journey-step-count">Step {currentJourneyStep} of {totalSteps}</span>
                                    </div>
                                    <div className="journey-list">
                                        {journeySteps.map((step) => {
                                            const isCompleted = step.id < currentJourneyStep;
                                            const isCurrent = step.id === currentJourneyStep;
                                            return (
                                                <div
                                                    key={step.id}
                                                    className={`journey-item ${isCompleted ? 'completed' : ''} ${isCurrent ? 'current' : ''}`}
                                                >
                                                    <div className="journey-dot">{isCompleted ? '✓' : step.id}</div>
                                                    <div className="journey-meta">
                                                        <h4>{step.title}</h4>
                                                        <p>{step.subtitle}</p>
                                                    </div>
                                                </div>
                                            );
                                        })}
                                    </div>
                                </aside>
                            </section>

                            <section className="dashboard-summary-bar">
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Credit Score</span>
                                    <strong style={{ color: creditScoreMeta.color }}>{creditScoreMeta.value}</strong>
                                    <small>{creditScoreMeta.label}</small>
                                </div>
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Profile Completion</span>
                                    <strong>{profileCompletionMeta.percentage}%</strong>
                                    <small>{profileCompletionMeta.helperText}</small>
                                </div>
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Active Loans</span>
                                    <strong>{activeLoanCount}</strong>
                                    <small>{activeLoanCount ? 'Repayment available' : 'No active liabilities'}</small>
                                </div>
                                <div className="summary-pill-card">
                                    <span className="summary-pill-label">Next Milestone</span>
                                    <strong>{nextMilestone.title}</strong>
                                    <small>{nextMilestone.subtitle}</small>
                                </div>
                            </section>

                            <section className="dashboard-panel-grid">
                                <div className="dashboard-panel dashboard-panel-actions">
                                    <div className="panel-header">
                                        <div>
                                            <p className="panel-kicker">Quick Access</p>
                                            <h3 className="section-title">Quick Actions</h3>
                                        </div>
                                        <span className="panel-chip">2 shortcuts</span>
                                    </div>
                                    <section className="action-grid">
                                        <div className="action-card action-card-repayment" onClick={() => setActiveTab('repayment')}>
                                            <div className="icon-box" style={{ background: '#ecfdf5', color: '#10b981' }}><UiIcon name="pay" /></div>
                                            <div className="action-info action-info-repayment">
                                                <div className="action-info-head">
                                                    <h4>Repayment Service</h4>
                                                    <span className="action-status-chip">
                                                        {activeLoanCount
                                                            ? (isHindi ? `${activeLoanCount} सक्रिय ऋण` : `${activeLoanCount} Active Loan${activeLoanCount > 1 ? 's' : ''}`)
                                                            : (isHindi ? 'कोई सक्रिय ऋण नहीं' : 'No Active Loan')}
                                                    </span>
                                                </div>
                                                <p>{isHindi ? 'पुनर्भुगतान राशि देखें और PayU होस्टेड चेकआउट पर जारी रखें।' : 'View repayment amount and continue to PayU hosted checkout.'}</p>
                                            </div>
                                            <div className="action-arrow" aria-hidden="true">
                                                →
                                            </div>
                                        </div>
                                        <div className="action-card" onClick={handleOpenSupportPopup}>
                                            <div className="icon-box" style={{ background: '#fff7ed', color: '#f97316' }}><UiIcon name="support" /></div>
                                            <div className="action-info">
                                                <h4>Help & Support</h4>
                                                <p>Connect with assistance anytime</p>
                                            </div>
                                        </div>
                                    </section>
                                </div>

                                <div className="dashboard-panel dashboard-panel-insights">
                                    <div className="panel-header">
                                        <div>
                                            <p className="panel-kicker">Account Snapshot</p>
                                            <h3 className="section-title">Today&apos;s Overview</h3>
                                        </div>
                                        <span className="panel-chip panel-chip-success">Ready</span>
                                    </div>
                                    <div className="insight-list">
                                        <div className="insight-item">
                                            <span className="insight-icon insight-icon-success">✓</span>
                                            <div>
                                                <h4>Login verified</h4>
                                                <p>Your mobile OTP and PAN details are available in this session.</p>
                                            </div>
                                        </div>
                                        <div className="insight-item">
                                            <span className="insight-icon">₹</span>
                                            <div>
                                                <h4>Current offer</h4>
                                                <p>
                                                    {hasCurrentOffer
                                                        ? `Up to ₹${displayedOfferAmount.toLocaleString('en-IN')} is available under the latest eligibility check.`
                                                        : `You can start the journey for up to ₹${displayedJourneyEntryAmount.toLocaleString('en-IN')}. Final offer will be updated after AA verification.`}
                                                </p>
                                            </div>
                                        </div>
                                        <div className="insight-item">
                                            <span className="insight-icon insight-icon-info">{activeLoanCount}</span>
                                            <div>
                                                <h4>Repayment status</h4>
                                                <p>
                                                    {activeLoanCount
                                                        ? (isHindi
                                                            ? `${activeLoanCount} सक्रिय ऋण पुनर्भुगतान के लिए उपलब्ध ${activeLoanCount > 1 ? 'हैं' : 'है'}।`
                                                            : `${activeLoanCount} active loan${activeLoanCount > 1 ? 's are' : ' is'} available for repayment.`)
                                                        : (isHindi
                                                            ? 'फिलहाल कोई सक्रिय देनदारी दिखाई नहीं दे रही है।'
                                                            : 'No active liabilities are currently visible.')}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </section>
                        </>
                    );
                }
            case 'loans':
                return (
                    <div className="profile-section">
                        <div className="profile-header-card repayment-header-card" style={{ background: 'linear-gradient(135deg, #1d4ed8 0%, #3b82f6 100%)' }}>
                            <div className="profile-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>💰</div>
                            <div className="profile-header-info repayment-header-info">
                                <div className="repayment-header-top">
                                    <h2>{isHindi ? 'मेरे लोन' : 'My Loans'}</h2>
                                    <span className="kyc-badge repayment-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>
                                        {isHindi
                                            ? `${activeLoanCount} सक्रिय लोन`
                                            : `${activeLoanCount} Active Loan${activeLoanCount > 1 ? 's' : ''}`}
                                    </span>
                                </div>
                                <p className="repayment-header-copy" style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>
                                    {activeLoanCount
                                        ? (isHindi ? 'पुनर्भुगतान-योग्य लोन नीचे दिए गए हैं' : 'Repayment-ready loans are listed below')
                                        : (isHindi ? 'कोई बकाया देनदारी नहीं' : 'No outstanding liabilities')}
                                </p>
                            </div>
                        </div>

                        {repaymentState.loans.length ? (
                            <div className="repayment-loan-grid">
                                {repaymentState.loans.map((loan) => (
                                    <div key={loan.loanId} className="repayment-loan-card">
                                        <div className="repayment-loan-head">
                                            <div>
                                                <h3>{loan.loanId}</h3>
                                                <p>{getLocalizedName(loan.customerName || user.name, language) || (loan.customerName || user.name)}</p>
                                            </div>
                                            <span className={`repayment-status-pill ${Number(loan.dueAmount || 0) > 0 ? 'pending' : 'paid'}`}>
                                                {Number(loan.dueAmount || 0) > 0
                                                    ? (isHindi ? 'सक्रिय' : 'Active')
                                                    : (isHindi ? 'बंद' : 'Closed')}
                                            </span>
                                        </div>
                                        <div className="repayment-loan-metrics">
                                            <div>
                                                <span>{isHindi ? 'स्वीकृत राशि' : 'Sanctioned'}</span>
                                                <strong>₹{Number(loan.sanctionedAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'कुल पुनर्भुगतान' : 'Total Repayment'}</span>
                                                <strong>₹{Number(loan.totalRepaymentAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'अब तक चुकाया' : 'Paid Till Now'}</span>
                                                <strong>₹{Number(loan.totalPaid || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'पुनर्भुगतान तिथि' : 'Repayment Date'}</span>
                                                <strong>{loan.repaymentDate || '--'}</strong>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div style={{ background: 'white', border: '2px dashed #e2e8f0', borderRadius: '20px', padding: '50px 30px', textAlign: 'center' }}>
                                <div style={{ fontSize: '4rem', marginBottom: '16px' }}>🏦</div>
                                <h3 style={{ color: '#1e293b', fontSize: '1.4rem', marginBottom: '10px' }}>{isHindi ? 'कोई सक्रिय लोन नहीं' : 'No Active Loans'}</h3>
                                <p style={{ color: '#64748b', marginBottom: '28px', lineHeight: '1.6' }}>
                                    {isHindi
                                        ? 'अभी आपके पास कोई सक्रिय लोन नहीं है।'
                                        : "You don't have any active loans right now."}
                                    <br />
                                    {isHindi
                                        ? 'लाइव ऑफर उपलब्ध होने पर आप यहाँ से आगे बढ़ सकते हैं।'
                                        : 'Once a live offer is available, you can continue from here.'}
                                </p>
                                <button className="primary-btn" onClick={() => setActiveTab('dashboard')} style={{ padding: '14px 40px', fontSize: '1rem' }}>
                                    {isHindi ? 'अभी आवेदन करें →' : 'Apply Now →'}
                                </button>
                            </div>
                        )}

                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>{repaymentState.loans.length}</div>
                                <div className="profile-stat-label">{isHindi ? 'कुल लोन' : 'Total Loans'}</div>
                                <div className="profile-stat-sub">{isHindi ? 'लाइफटाइम' : 'Lifetime'}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>
                                    ₹{repaymentState.loans.reduce((sum, loan) => sum + Math.max(0, Number(loan.totalRepaymentAmount || 0) - Number(loan.dueAmount || 0)), 0).toLocaleString('en-IN')}
                                </div>
                                <div className="profile-stat-label">{isHindi ? 'चुकाई गई राशि' : 'Amount Repaid'}</div>
                                <div className="profile-stat-sub">{isHindi ? 'दिख रहे लोन' : 'Visible loans'}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: hasCurrentOffer ? '#ea580c' : '#94a3b8' }}>
                                    {hasCurrentOffer ? `Up to ₹${displayedOfferAmount.toLocaleString('en-IN')}` : `Up to ₹${displayedJourneyEntryAmount.toLocaleString('en-IN')}`}
                                </div>
                                <div className="profile-stat-label">{isHindi ? 'वर्तमान ऑफर' : 'Current Offer'}</div>
                                <div className="profile-stat-sub">{hasCurrentOffer ? (isHindi ? 'लाइव पात्रता' : 'Live eligibility') : (isHindi ? 'अंतिम राशि AA के बाद' : 'Final amount after AA')}</div>
                            </div>
                        </div>
                    </div>
                );
            case 'repayment':
                return (
                    <div className="profile-section">
                        <div className="profile-header-card repayment-header-card" style={{ background: 'linear-gradient(135deg, #059669 0%, #10b981 100%)' }}>
                            <div className="profile-avatar repayment-avatar" style={{ background: 'rgba(255,255,255,0.2)', fontSize: '2.5rem' }}>💳</div>
                            <div className="profile-header-info repayment-header-info">
                                <div className="repayment-header-top">
                                    <h2>{isHindi ? 'रीपेमेंट सेवा' : 'Repayment Service'}</h2>
                                    <span className="kyc-badge repayment-badge" style={{ background: 'rgba(255,255,255,0.15)', color: 'white', border: '1px solid rgba(255,255,255,0.3)' }}>
                                        {activeLoanCount
                                            ? (isHindi ? `${activeLoanCount} सक्रिय ऋण` : `${activeLoanCount} Active Loan${activeLoanCount > 1 ? 's' : ''}`)
                                            : (isHindi ? 'कोई बकाया नहीं' : 'No Dues Pending')}
                                    </span>
                                </div>
                                <p className="repayment-header-copy" style={{ color: 'rgba(255,255,255,0.7)', margin: '6px 0 0', fontSize: '0.9rem' }}>
                                    {isHindi ? 'पुनर्भुगतान राशि देखें और PayU होस्टेड चेकआउट पर जारी रखें।' : 'View repayment amount and continue to PayU hosted checkout.'}
                                </p>
                            </div>
                        </div>

                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#10b981' }}>
                                    ₹{repaymentState.loans.reduce((sum, loan) => sum + Number(loan.totalRepaymentAmount || 0), 0).toLocaleString('en-IN')}
                                </div>
                                <div className="profile-stat-label">{isHindi ? 'कुल पुनर्भुगतान बुक' : 'Total Repayment Book'}</div>
                                <div className="profile-stat-sub">{isHindi ? 'दिख रहे लोन में' : 'Across visible loans'}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>
                                    ₹{repaymentState.loans.reduce((sum, loan) => sum + Number(loan.dueAmount || 0), 0).toLocaleString('en-IN')}
                                </div>
                                <div className="profile-stat-label">{isHindi ? 'बकाया देय' : 'Outstanding Due'}</div>
                                <div className="profile-stat-sub">{isHindi ? 'अभी देय' : 'Payable now'}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#f59e0b' }}>{activeLoanCount}</div>
                                <div className="profile-stat-label">{isHindi ? 'लोन उपलब्ध' : 'Loans Available'}</div>
                                <div className="profile-stat-sub">{isHindi ? 'होस्टेड चेकआउट सक्षम' : 'Hosted checkout enabled'}</div>
                            </div>
                        </div>

                        {repaymentState.error && (
                            <div className="repayment-alert">{repaymentState.error}</div>
                        )}

                        {repaymentState.loading ? (
                            <div className="repayment-empty-card">
                                <div style={{ fontSize: '2.6rem', marginBottom: '12px' }}>⏳</div>
                                <h3>{isHindi ? 'पुनर्भुगतान विवरण लोड हो रहा है' : 'Loading repayment details'}</h3>
                                <p>{isHindi ? 'कृपया प्रतीक्षा करें, हम आपके लोन और देय राशि ला रहे हैं।' : 'Please wait while we fetch your loans and payable amount.'}</p>
                            </div>
                        ) : repaymentState.loans.length ? (
                            <div className="repayment-loan-grid">
                                {repaymentState.loans.map((loan) => (
                                    <div key={loan.loanId} className="repayment-loan-card">
                                        <div className="repayment-loan-head">
                                            <div>
                                                <h3>{loan.loanId}</h3>
                                                <p>{getLocalizedName(loan.customerName || user.name, language) || (loan.customerName || user.name)}</p>
                                            </div>
                                            <span className={`repayment-status-pill ${Number(loan.dueAmount || 0) > 0 ? 'pending' : 'paid'}`}>
                                                {Number(loan.dueAmount || 0) > 0
                                                    ? (isHindi ? 'अभी देय' : 'Due now')
                                                    : (isHindi ? 'भुगतान हो चुका' : 'Paid')}
                                            </span>
                                        </div>
                                        <div className="repayment-loan-metrics">
                                            <div>
                                                <span>{isHindi ? 'कुल पुनर्भुगतान' : 'Total Repayment'}</span>
                                                <strong>₹{Number(loan.totalRepaymentAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'अब तक चुकाया' : 'Paid Till Now'}</span>
                                                <strong>₹{Number(loan.totalPaid || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'आज की देय पुनर्भुगतान राशि' : 'Due Today'}</span>
                                                <strong>₹{Number(loan.dueAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'बकाया' : 'Outstanding'}</span>
                                                <strong>₹{Number(loan.dueAmount || 0).toLocaleString('en-IN')}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'पुनर्भुगतान तिथि' : 'Repayment Date'}</span>
                                                <strong>{loan.repaymentDate || '--'}</strong>
                                            </div>
                                            <div>
                                                <span>{isHindi ? 'अंतिम भुगतान' : 'Latest Payment'}</span>
                                                <strong>{loan.latestPaymentAt ? new Date(loan.latestPaymentAt).toLocaleDateString('en-IN') : '--'}</strong>
                                            </div>
                                        </div>
                                        <div className="repayment-loan-footer">
                                            <div className="repayment-loan-footer-meta">
                                                <span className="repayment-footer-label">{isHindi ? 'स्थिति' : 'Stage'}</span>
                                                <strong>
                                                    {isHindi
                                                        ? ({
                                                            SUMMARY_CONFIRMED: 'सारांश पुष्ट',
                                                            SUMMARY_READY: 'सारांश तैयार',
                                                            DISBURSED: 'वितरित',
                                                            CLOSED: 'बंद'
                                                        }[String(loan.stage || '').toUpperCase()] || (loan.stage || '--'))
                                                        : (loan.stage || '--')}
                                                </strong>
                                            </div>
                                            <div className="repayment-payment-box">
                                                <label className="repayment-payment-label" htmlFor={`partial-payment-${loan.loanId}`}>
                                                    {isHindi ? 'आंशिक भुगतान राशि' : 'Part Payment Amount'}
                                                </label>
                                                <div className="repayment-payment-controls">
                                                    <input
                                                        id={`partial-payment-${loan.loanId}`}
                                                        type="number"
                                                        inputMode="decimal"
                                                        min="1"
                                                        step="0.01"
                                                        max={Number(loan.dueAmount || 0)}
                                                        placeholder={isHindi ? `अधिकतम ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}` : `Max ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}`}
                                                        value={partialPaymentInputs[loan.loanId] || ''}
                                                        onChange={(event) => handlePartialPaymentChange(loan.loanId, event.target.value)}
                                                        disabled={Number(loan.dueAmount || 0) <= 0 || repaymentState.initiating === loan.loanId}
                                                        className="repayment-payment-input"
                                                    />
                                                    <button
                                                        className="secondary-btn repayment-pay-btn repayment-pay-btn-secondary"
                                                        disabled={Number(loan.dueAmount || 0) <= 0 || repaymentState.initiating === loan.loanId}
                                                        onClick={() => handleInitiatePayment(loan, { payFullDue: true })}
                                                    >
                                                        {repaymentState.initiating === loan.loanId
                                                            ? (isHindi ? 'रीडायरेक्ट हो रहा है...' : 'Redirecting...')
                                                            : (isHindi
                                                                ? `पूरी देय राशि ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}`
                                                                : `Pay Full Due ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}`)}
                                                    </button>
                                                    <button
                                                        className="primary-btn repayment-pay-btn"
                                                        disabled={Number(loan.dueAmount || 0) <= 0 || repaymentState.initiating === loan.loanId}
                                                        onClick={() => handleInitiatePayment(loan)}
                                                    >
                                                        {repaymentState.initiating === loan.loanId
                                                            ? (isHindi ? 'रीडायरेक्ट हो रहा है...' : 'Redirecting...')
                                                            : (partialPaymentInputs[loan.loanId]
                                                                ? (isHindi ? 'आंशिक भुगतान करें' : 'Pay Part Amount')
                                                                : (isHindi
                                                                    ? `भुगतान करें ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}`
                                                                    : `Pay ₹${Number(loan.dueAmount || 0).toLocaleString('en-IN')}`))}
                                                    </button>
                                                </div>
                                                <p className="repayment-payment-hint">
                                                    {partialPaymentInputs[loan.loanId]
                                                        ? (isHindi
                                                            ? `दर्ज राशि ₹${Number(partialPaymentInputs[loan.loanId] || 0).toLocaleString('en-IN')} PayU पर भेजी जाएगी।`
                                                            : `Entered amount ₹${Number(partialPaymentInputs[loan.loanId] || 0).toLocaleString('en-IN')} will be sent to PayU.`)
                                                        : (isHindi
                                                            ? 'राशि खाली छोड़ने पर पूरी बकाया देय राशि भेजी जाएगी।'
                                                            : 'Leave this blank to pay the full outstanding amount.')}
                                                </p>
                                            </div>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : (
                            <div className="repayment-empty-card">
                                <div style={{ fontSize: '4rem', marginBottom: '16px' }}>📋</div>
                                <h3>{isHindi ? 'कोई पुनर्भुगतान लोन उपलब्ध नहीं' : 'No repayment loans available'}</h3>
                                <p>{isHindi ? 'जैसे ही डिस्बर्सल-रेडी जर्नी उपलब्ध होगी, आपके लोन का विवरण यहाँ दिखेगा।' : 'Your loan details will appear here once a disbursal-ready journey is available.'}</p>
                            </div>
                        )}
                    </div>
                );
            case 'profile':
                return (
                    <div className="profile-section">
                        {/* Profile Header Card - Restructured for Large Image */}
                        <div className="profile-header-card" style={{
                            flexDirection: 'column',
                            textAlign: 'center',
                            padding: '60px 20px',
                            background: 'linear-gradient(135deg, #1e293b 0%, #0f172a 100%)',
                            borderRadius: '30px',
                            border: '1px solid rgba(255,255,255,0.05)'
                        }}>
                            <div className="profile-avatar" style={{
                                width: '220px',
                                height: '220px',
                                margin: '0 auto 25px',
                                border: '6px solid rgba(255,255,255,0.1)',
                                boxShadow: '0 20px 40px rgba(0,0,0,0.3)',
                                borderRadius: '24px' // Changed from circle to square box
                            }}>
                                {user.profilePic ? (
                                    <img src={user.profilePic} alt="Profile" style={{ width: '100%', height: '100%', borderRadius: '18px', objectFit: 'cover' }} />
                                ) : (
                                    <div style={{ fontSize: '4rem' }}>{(localizedUserName || 'U').split(' ').map(n => n[0]).join('')}</div>
                                )}
                            </div>

                            <div className="profile-header-info" style={{ marginLeft: 0 }}>
                                <h2 style={{ fontSize: '2.4rem', color: 'white', marginBottom: '8px' }}>{localizedUserName}</h2>
                                <span className="kyc-badge" style={{ fontSize: '1rem', padding: '6px 16px' }}>
                                    {isHindi ? '✓ केवाईसी सत्यापित' : '✓ KYC Verified'}
                                </span>
                                <p style={{ color: 'rgba(255,255,255,0.5)', margin: '15px 0 0', fontSize: '1rem' }}>
                                    {isHindi ? 'सदस्यता शुरू: ' : 'Member since '}
                                    {user.joinedAt
                                        ? new Date(user.joinedAt).toLocaleString(isHindi ? 'hi-IN' : 'en-IN', { month: 'short', year: 'numeric' })
                                        : (isHindi ? 'उपलब्ध नहीं' : 'N/A')}
                                </p>
                            </div>
                        </div>

                        {/* Info Grid */}
                        <div className="profile-info-grid">
                            <div className="profile-info-card">
                                <span className="info-label">{isHindi ? '📱 मोबाइल नंबर' : '📱 Mobile Number'}</span>
                                <span className="info-value">+91 {user.mobile}</span>
                            </div>

                            <div className="profile-info-card">
                                <span className="info-label">{isHindi ? '🪪 पैन नंबर' : '🪪 PAN Number'}</span>
                                <span className="info-value">{user.panNumber || '--'}</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">{isHindi ? '🎂 जन्म तिथि' : '🎂 Date of Birth'}</span>
                                <span className="info-value">{formatDobDisplayValue(user.dob, isHindi ? 'hi-IN' : 'en-IN')}</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">{isHindi ? '🆔 आधार (आखिरी 4)' : '🆔 Aadhaar (Last 4)'}</span>
                                <span className="info-value">{getAadhaarDisplayValue(user.aadhaarMaskedUid, user.aadhaarLast4)}</span>
                            </div>
                            <div className="profile-info-card">
                                <span className="info-label">{isHindi ? '📍 पैन पता' : '📍 PAN Address'}</span>
                                <span className="info-value">{user.panAddress || '--'}</span>
                            </div>
                        </div>

                        {/* Stats Row */}
                        <div className="profile-stats-row">
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: creditScoreMeta.color }}>{creditScoreMeta.value}</div>
                                <div className="profile-stat-label">{isHindi ? 'सिबिल स्कोर' : 'CIBIL Score'}</div>
                                <div className="profile-stat-sub">{creditScoreMeta.label}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: hasCurrentOffer ? '#ea580c' : '#94a3b8' }}>
                                    {hasCurrentOffer ? `₹${displayedOfferAmount.toLocaleString('en-IN')}` : `₹${displayedJourneyEntryAmount.toLocaleString('en-IN')}`}
                                </div>
                                <div className="profile-stat-label">{isHindi ? 'वर्तमान ऑफर' : 'Current Offer'}</div>
                                <div className="profile-stat-sub">{hasCurrentOffer ? (isHindi ? 'लाइव पात्रता' : 'Live eligibility') : (isHindi ? 'AA के बाद फाइनल' : 'Final after AA')}</div>
                            </div>
                            <div className="profile-stat-divider" />
                            <div className="profile-stat">
                                <div className="profile-stat-value" style={{ color: '#3b82f6' }}>₹{user.marketingLimit.toLocaleString('en-IN')}</div>
                                <div className="profile-stat-label">{isHindi ? 'अधिकतम ऋण सीमा' : 'Max Loan Limit'}</div>
                                <div className="profile-stat-sub">{isHindi ? 'वास्तविक ऑफर नहीं' : 'Not the live offer'}</div>
                            </div>
                        </div>
                    </div>
                );
            case 'settings':
                return (
                    <div className="settings-page">
                        <section className="settings-hero">
                            <div className="settings-hero-copy">
                                <p className="settings-kicker">{isHindi ? 'सिस्टम प्राथमिकताएँ' : 'System Preferences'}</p>
                                <h2>{isHindi ? 'सेटिंग्स और सुरक्षा' : 'Settings & Security'}</h2>
                                <p>{isHindi ? 'इस कियोस्क-सहायता प्राप्त खाते के लिए सेशन नियंत्रण, सेवा स्थिति और सहायता विवरण देखें।' : 'Review session controls, service status, and support details for this kiosk-assisted account.'}</p>
                            </div>
                            <div className="settings-version-card">
                                <span>{isHindi ? 'एप्लिकेशन संस्करण' : 'Application Version'}</span>
                                <strong>v1.0.0</strong>
                                <small>{isHindi ? 'नवीनतम डिप्लॉय किया गया बिल्ड' : 'Latest deployed build'}</small>
                            </div>
                        </section>

                        <section className="settings-grid">
                            <div className="settings-card settings-card-primary">
                                <div className="settings-card-head">
                                    <div>
                                        <p className="settings-card-kicker">{isHindi ? 'खाता नियंत्रण' : 'Account Control'}</p>
                                        <h3>{isHindi ? 'सुरक्षा अवलोकन' : 'Security Overview'}</h3>
                                    </div>
                                    <span className="settings-status-pill">{isHindi ? 'सुरक्षित' : 'Protected'}</span>
                                </div>
                                <div className="settings-list">
                                    <div className="settings-row">
                                        <div>
                                            <strong>{isHindi ? 'ओटीपी प्रमाणीकरण' : 'OTP Authentication'}</strong>
                                            <span>{isHindi ? 'लॉगिन एक्सेस मोबाइल ओटीपी से सत्यापित होता है।' : 'Login access is validated using mobile OTP.'}</span>
                                        </div>
                                        <b>{isHindi ? 'सक्षम' : 'Enabled'}</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>{isHindi ? 'सेशन बाइंडिंग' : 'Session Binding'}</strong>
                                            <span>{isHindi ? 'प्रोफाइल एक्सेस से पहले पैन, मोबाइल और ब्यूरो मिलान जाँचा जाता है।' : 'PAN, mobile, and bureau matching are checked before profile access.'}</span>
                                        </div>
                                        <b>{isHindi ? 'सक्रिय' : 'Active'}</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>{isHindi ? 'केवाईसी निरंतरता' : 'KYC Continuation'}</strong>
                                            <span>{isHindi ? 'आपका डैशबोर्ड नवीनतम सत्यापित चरण से फिर शुरू होता है।' : 'Your dashboard resumes from the latest verified stage.'}</span>
                                        </div>
                                        <b>{isHindi ? 'तैयार' : 'Ready'}</b>
                                    </div>
                                </div>
                            </div>

                            <div className="settings-card">
                                <div className="settings-card-head">
                                    <div>
                                        <p className="settings-card-kicker">{isHindi ? 'प्राथमिकताएँ' : 'Preferences'}</p>
                                        <h3>{isHindi ? 'सामान्य सेटिंग्स' : 'General Settings'}</h3>
                                    </div>
                                </div>
                                <div className="settings-list">
                                    <div className="settings-row">
                                        <div>
                                            <strong>{isHindi ? 'भाषा' : 'Language'}</strong>
                                            <span>{isHindi ? 'कियोस्क वर्कफ़्लो की वर्तमान डिस्प्ले भाषा।' : 'Current display language for the kiosk workflow.'}</span>
                                        </div>
                                        <b>{isHindi ? 'हिंदी' : 'English'}</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>{isHindi ? 'सूचनाएँ' : 'Notifications'}</strong>
                                            <span>{isHindi ? 'जर्नी प्रॉम्प्ट और पुनर्भुगतान रिमाइंडर दिखाई देते रहेंगे।' : 'Journey prompts and repayment reminders remain visible.'}</span>
                                        </div>
                                        <b>{isHindi ? 'सक्षम' : 'Enabled'}</b>
                                    </div>
                                    <div className="settings-row">
                                        <div>
                                            <strong>{isHindi ? 'सहायता चैनल' : 'Support Channel'}</strong>
                                            <span>{isHindi ? 'कियोस्क सपोर्ट एस्केलेशन के माध्यम से सहायता उपलब्ध है।' : 'Assistance is available through kiosk support escalation.'}</span>
                                        </div>
                                        <b>{isHindi ? 'सक्रिय' : 'Live'}</b>
                                    </div>
                                </div>
                            </div>

                            <div className="settings-card">
                                <div className="settings-card-head">
                                    <div>
                                        <p className="settings-card-kicker">{isHindi ? 'सेवा विवरण' : 'Service Details'}</p>
                                        <h3>{isHindi ? 'संस्था और सहायता' : 'Institution & Help'}</h3>
                                    </div>
                                </div>
                                <div className="settings-service-grid">
                                    <div className="settings-service-item">
                                        <span>{isHindi ? 'पंजीकृत एनबीएफसी' : 'Registered NBFC'}</span>
                                        <strong>Pawansut Holding Limited</strong>
                                    </div>
                                    <div className="settings-service-item">
                                        <span>{isHindi ? 'सहायता नंबर' : 'Support Number'}</span>
                                        <strong>1800-XXX-XXXX</strong>
                                    </div>
                                    <div className="settings-service-item">
                                        <span>{isHindi ? 'पुनर्भुगतान मोड' : 'Repayment Mode'}</span>
                                        <strong>PayU Hosted Checkout</strong>
                                    </div>
                                    <div className="settings-service-item">
                                        <span>{isHindi ? 'सत्यापन मोड' : 'Verification Mode'}</span>
                                        <strong>OTP + PAN + KYC</strong>
                                    </div>
                                </div>
                            </div>

                            <div className="settings-card settings-signout-card">
                                <div className="settings-signout-actions">
                                    <button className="settings-logout-btn settings-logout-btn-primary" onClick={handleLogout}>{isHindi ? 'लॉगआउट' : 'Logout'}</button>
                                    {kioskRuntime.isElectron && (
                                        <button
                                            className="settings-logout-btn"
                                            onClick={handleKioskExit}
                                            style={{
                                                background: kioskRuntime.adminExitConfigured ? '#1e293b' : '#64748b',
                                                color: '#fff'
                                            }}
                                        >
                                            {kioskRuntime.adminExitConfigured
                                                ? (isHindi ? 'कियोस्क से बाहर निकलें' : 'Exit Kiosk')
                                                : (isHindi ? 'कियोस्क एक्ज़िट सेटअप' : 'Exit Kiosk Setup')}
                                        </button>
                                    )}
                                </div>
                                <div className="settings-signout-text">
                                    <p className="settings-card-kicker">{isHindi ? 'सेशन समाप्ति' : 'Session Exit'}</p>
                                    <h3>{isHindi ? 'साइन आउट' : 'Sign Out'}</h3>
                                    <p className="settings-signout-copy">{isHindi ? 'जब आप खाता समीक्षा पूरी कर लें, तब इस कियोस्क सेशन को सुरक्षित रूप से समाप्त करें।' : 'End this kiosk session securely when you are done reviewing your account.'}</p>
                                </div>
                            </div>
                        </section>
                    </div>
                );
            default:
                return null;
        }
    };

    return (
        <div className={`dashboard-wrapper ${isSidebarExpanded ? 'sidebar-expanded' : ''}`}>
            {/* Confetti / Flower Effect */}
            {confetti.length > 0 && (
                <div className="confetti-container">
                    {confetti.map(p => (
                        <div
                            key={p.id}
                            className="confetti-piece"
                            style={{
                                left: `${p.left}%`,
                                backgroundColor: p.color,
                                animationDelay: `${p.delay}s`,
                                animationDuration: `${p.duration}s`,
                                transform: `rotate(${p.rotate}deg)`
                            }}
                        />
                    ))}
                </div>
            )}

            {/* Congratulations Modal */}
            {showCongrats && (
                <div className="popup-overlay">
                    <div className="popup-box congrats-modal">
                        <div style={{ fontSize: '4rem', marginBottom: '10px' }}>🎊</div>
                        <h2 className="congrats-title">
                            Congratulations, {(user.name && user.name.toLowerCase() !== 'new user') ? localizedFirstName : 'Customer'}!
                        </h2>
                        <p style={{ fontSize: '1.2rem', margin: '10px 0' }}>We have something special for you.</p>
                        <div style={{ padding: '20px', background: '#fff7ed', borderRadius: '20px', border: '1px dashed #f97316', margin: '20px 0' }}>
                            <span style={{ color: '#94a3b8', fontSize: '0.9rem', textTransform: 'uppercase', letterSpacing: '1px' }}>
                                {hasCurrentOffer ? 'Current Eligible Offer' : 'Pre-Qualified Journey Limit'}
                            </span>
                            <span className="congrats-amount">
                                {hasCurrentOffer ? `Up to ₹${displayedOfferAmount.toLocaleString('en-IN')}` : `Up to ₹${displayedJourneyEntryAmount.toLocaleString('en-IN')}`}
                            </span>
                            <p style={{ color: hasCurrentOffer ? '#10b981' : '#64748b', fontWeight: '700', margin: 0 }}>
                                {hasCurrentOffer ? '✓ Instant Disbursement Available' : 'Final eligible amount will be updated after AA verification'}
                            </p>
                        </div>
                        <button className="celebrate-btn" onClick={() => setShowCongrats(false)}>
                            {hasCurrentOffer ? 'Awesome! Check My Offer →' : 'Okay, Show Status →'}
                        </button>
                    </div>
                </div>
            )}

            {showLogoutConfirm && (
                <div className="popup-overlay">
                    <div className="popup-box" style={{ paddingTop: '28px' }}>
                        <h3 style={{ margin: '0 0 10px', color: '#1e293b' }}>{isHindi ? 'लॉगआउट की पुष्टि करें' : 'Confirm Logout'}</h3>
                        <p style={{ marginTop: 0 }}>{isHindi ? 'क्या आप इस सेशन से लॉगआउट करना चाहते हैं?' : 'Do you want to log out from this session?'}</p>
                        <div style={{ display: 'flex', gap: '12px', marginTop: '18px' }}>
                            <button
                                type="button"
                                onClick={() => setShowLogoutConfirm(false)}
                                style={{ flex: 1, background: '#cb7b18ff', color: '#1e293b', border: 'none', borderRadius: '12px', padding: '12px 16px', fontWeight: 700, cursor: 'pointer' }}
                            >
                                {isHindi ? 'रद्द करें' : 'Cancel'}
                            </button>
                            <button
                                type="button"
                                onClick={confirmLogout}
                                style={{ flex: 1, background: '#dc2626', color: '#fff', border: 'none', borderRadius: '12px', padding: '12px 16px', fontWeight: 700, cursor: 'pointer' }}
                            >
                                {isHindi ? 'लॉगआउट' : 'Logout'}
                            </button>
                        </div>
                    </div>
                </div>
            )}

            {showSupportModal && (
                <div className="popup-overlay">
                    <div className="popup-box support-modal-box">
                        <div className="support-modal-header">
                            <div>
                                <h3>Help & Support</h3>
                                <p>Fill in all mandatory fields and send your request.</p>
                            </div>
                            <button
                                type="button"
                                className="support-modal-close"
                                aria-label="Close help and support"
                                onClick={() => setShowSupportModal(false)}
                            >
                                ×
                            </button>
                        </div>
                        <SupportRequestForm
                            embedded
                            onCancel={() => setShowSupportModal(false)}
                            onSuccess={handleSupportSuccess}
                        />
                    </div>
                </div>
            )}

            {supportToast.show && (
                <div className="support-toast" role="status" aria-live="polite">
                    {supportToast.message}
                </div>
            )}

            {/* Floating Sidebar */}
            <nav className={`sidebar ${isSidebarExpanded ? 'expanded' : ''}`}>
                <button
                    type="button"
                    className="sidebar-toggle"
                    onClick={() => setIsSidebarExpanded((prev) => !prev)}
                    aria-label={isSidebarExpanded
                        ? (isHindi ? 'साइडबार छोटा करें' : 'Collapse sidebar')
                        : (isHindi ? 'साइडबार फैलाएं' : 'Expand sidebar')}
                    title={isSidebarExpanded
                        ? (isHindi ? 'साइडबार छोटा करें' : 'Collapse sidebar')
                        : (isHindi ? 'साइडबार फैलाएं' : 'Expand sidebar')}
                >
                    <UiIcon name={isSidebarExpanded ? 'chevron-left' : 'chevron-right'} />
                </button>
                {sidebarItems.map((item) => (
                    <div
                        key={item.key}
                        className={`sidebar-icon ${activeTab === item.key ? 'active' : ''}`}
                        onClick={() => setActiveTab(item.key)}
                        title={item.label}
                    >
                        <UiIcon name={item.icon} />
                        <span className="sidebar-label">{item.label}</span>
                    </div>
                ))}
                <div className="sidebar-icon logout" onClick={handleLogout} title={isHindi ? 'लॉग आउट' : 'Log Out'}>
                    <UiIcon name="logout" />
                    <span className="sidebar-label">{isHindi ? 'लॉग आउट' : 'Log Out'}</span>
                </div>
            </nav>

            <div className="dashboard-container">
                {/* Header */}
                <header className="dashboard-header">
                    <div className="user-welcome">
                        <h2>Welcome back, {localizedUserName}!</h2>
                        <p>Financial freedom is just a click away.</p>
                    </div>
                </header>

                {/* Dynamic Content */}
                {renderContent()}
            </div>
        </div>
    );
}

export default Dashboard;
