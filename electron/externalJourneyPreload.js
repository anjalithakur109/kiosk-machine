const useNativeTouchKeyboard = process.argv.some((arg) => arg === '--finncube-native-touch-keyboard=1');

if (!useNativeTouchKeyboard) {
    if (document.readyState === 'loading') {
        window.addEventListener('DOMContentLoaded', () => {
            require('./injectedKeyboard');
        }, { once: true });
    } else {
        require('./injectedKeyboard');
    }
}
