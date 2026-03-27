if (document.readyState === 'loading') {
    window.addEventListener('DOMContentLoaded', () => {
        require('./injectedKeyboard');
    }, { once: true });
} else {
    require('./injectedKeyboard');
}
