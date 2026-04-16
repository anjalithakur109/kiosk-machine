(function () {
    if (window.__finncubeExternalKeyboardInjected) {
        return;
    }
    window.__finncubeExternalKeyboardInjected = true;

    const STYLE_ID = 'finncube-external-keyboard-style';
    const ROOT_ID = 'finncube-external-keyboard-root';
    const VALID_INPUT_TYPES = new Set(['', 'text', 'search', 'email', 'tel', 'number', 'password', 'url']);
    const KEYBOARD_ROWS = {
        alphanumeric: [
            ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
            ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
            ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
            ['SHIFT', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'BACKSPACE'],
            ['SPACE', 'CLEAR', 'DONE']
        ],
        numeric: [
            ['1', '2', '3'],
            ['4', '5', '6'],
            ['7', '8', '9'],
            ['0', 'BACKSPACE'],
            ['CLEAR', 'DONE']
        ],
        email: [
            ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
            ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
            ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
            ['SHIFT', 'z', 'x', 'c', 'v', 'b', 'n', 'm', 'BACKSPACE'],
            ['@', '.', '_', '-', 'SPACE', 'DONE']
        ]
    };

    let activeInput = null;
    let currentLayout = 'alphanumeric';
    let isUppercase = false;
    let keyboardRoot = null;

    const ensureStyle = () => {
        if (document.getElementById(STYLE_ID)) {
            return;
        }

        const style = document.createElement('style');
        style.id = STYLE_ID;
        style.textContent = `
            body.finncube-external-keyboard-open {
                padding-bottom: 280px !important;
                box-sizing: border-box;
            }
            #${ROOT_ID} {
                position: fixed;
                left: 0;
                right: 0;
                bottom: 0;
                z-index: 2147483647;
                display: none;
                padding: 12px 14px calc(env(safe-area-inset-bottom, 0px) + 12px);
                background: linear-gradient(180deg, rgba(15, 23, 42, 0.96), rgba(2, 6, 23, 0.98));
                box-shadow: 0 -18px 40px rgba(15, 23, 42, 0.32);
                border-top: 1px solid rgba(255, 255, 255, 0.08);
                font-family: Arial, sans-serif;
            }
            #${ROOT_ID}.open {
                display: block;
            }
            #${ROOT_ID} .fk-row {
                display: flex;
                gap: 8px;
                justify-content: center;
                margin-top: 8px;
            }
            #${ROOT_ID} .fk-key {
                min-width: 58px;
                border: 0;
                border-radius: 12px;
                background: #f8fafc;
                color: #0f172a;
                font-size: 18px;
                font-weight: 700;
                padding: 14px 12px;
                cursor: pointer;
                touch-action: manipulation;
                box-shadow: 0 4px 10px rgba(15, 23, 42, 0.14);
            }
            #${ROOT_ID} .fk-key.fk-wide {
                min-width: 110px;
            }
            #${ROOT_ID} .fk-key.fk-space {
                min-width: 220px;
            }
            #${ROOT_ID} .fk-key.fk-action {
                background: #f59e0b;
            }
            #${ROOT_ID} .fk-key.fk-done {
                background: #22c55e;
                color: #052e16;
            }
        `;
        document.head.appendChild(style);
    };

    const ensureRoot = () => {
        if (keyboardRoot && keyboardRoot.isConnected) {
            return keyboardRoot;
        }

        keyboardRoot = document.createElement('div');
        keyboardRoot.id = ROOT_ID;
        keyboardRoot.addEventListener('mousedown', (event) => event.preventDefault());
        keyboardRoot.addEventListener('touchstart', (event) => event.preventDefault(), { passive: false });
        document.body.appendChild(keyboardRoot);
        return keyboardRoot;
    };

    const isEditableInput = (element) => {
        if (!element || element.disabled || element.readOnly) {
            return false;
        }
        if (element.tagName === 'TEXTAREA') {
            return true;
        }
        if (element.tagName !== 'INPUT') {
            return false;
        }
        const inputType = String(element.getAttribute('type') || '').trim().toLowerCase();
        return VALID_INPUT_TYPES.has(inputType);
    };

    const applyManualPolicy = (root) => {
        if (!root || typeof root.querySelectorAll !== 'function') {
            return;
        }
        root.querySelectorAll('input, textarea').forEach((node) => {
            if (!node.getAttribute('virtualkeyboardpolicy')) {
                node.setAttribute('virtualkeyboardpolicy', 'manual');
            }
        });
    };

    const hideNativeKeyboard = () => {
        try {
            if (navigator.virtualKeyboard?.hide) {
                navigator.virtualKeyboard.hide();
            }
        } catch (_error) {
        }
    };

    const collectHintText = (element) => {
        if (!element || typeof element.getAttribute !== 'function') {
            return '';
        }

        const tokens = [
            element.getAttribute('name'),
            element.getAttribute('id'),
            element.getAttribute('placeholder'),
            element.getAttribute('aria-label'),
            element.getAttribute('aria-labelledby'),
            element.getAttribute('data-testid'),
            element.getAttribute('class')
        ];

        const directLabel = element.labels && element.labels.length
            ? Array.from(element.labels).map((label) => label.textContent || '')
            : [];

        const fieldContainer = element.closest?.('label, .form-group, .form-field, .field, .input-group, .otp, .pin, .mpin') || null;
        if (fieldContainer) {
            tokens.push(fieldContainer.textContent || '');
        }

        return [...tokens, ...directLabel]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
    };

    const detectLayout = (element) => {
        const type = String(element.getAttribute('type') || '').toLowerCase();
        const inputMode = String(element.getAttribute('inputmode') || '').toLowerCase();
        const autocomplete = String(element.getAttribute('autocomplete') || '').toLowerCase();
        const maxLength = Number(element.getAttribute('maxlength') || element.maxLength || 0);
        const hintText = collectHintText(element);

        if (type === 'email' || hintText.includes('email')) {
            return 'email';
        }
        const looksLikePasswordPinField =
            type === 'password' ||
            hintText.includes('password') ||
            hintText.includes('secure access');

        if (
            inputMode === 'numeric' ||
            inputMode === 'decimal' ||
            inputMode === 'tel' ||
            type === 'number' ||
            type === 'tel' ||
            hintText.includes('otp') ||
            hintText.includes('one time') ||
            hintText.includes('pin') ||
            hintText.includes('mpin') ||
            hintText.includes('m pin') ||
            hintText.includes('passcode') ||
            hintText.includes('mobile') ||
            hintText.includes('aadhaar') ||
            hintText.includes('account') ||
            autocomplete === 'one-time-code' ||
            looksLikePasswordPinField ||
            (type === 'password' && maxLength > 0 && maxLength <= 8)
        ) {
            try {
                element.setAttribute('inputmode', 'numeric');
                element.setAttribute('pattern', '[0-9]*');
                if (type === 'password') {
                    element.setAttribute('autocomplete', 'one-time-code');
                }
            } catch (_error) {
            }
            return 'numeric';
        }
        return 'alphanumeric';
    };

    const updateValue = (input, value, nextPos) => {
        const prototype = input instanceof HTMLTextAreaElement
            ? window.HTMLTextAreaElement.prototype
            : window.HTMLInputElement.prototype;
        const descriptor = Object.getOwnPropertyDescriptor(prototype, 'value');
        if (descriptor?.set) {
            descriptor.set.call(input, value);
        } else {
            input.value = value;
        }
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
        input.focus({ preventScroll: true });
        if (typeof input.setSelectionRange === 'function') {
            try {
                input.setSelectionRange(nextPos, nextPos);
            } catch (_error) {
            }
        }
    };

    const handleKeyPress = (key) => {
        if (!activeInput || !isEditableInput(activeInput)) {
            return;
        }

        if (key === 'SHIFT') {
            isUppercase = !isUppercase;
            renderKeyboard();
            return;
        }

        if (key === 'DONE') {
            closeKeyboard();
            return;
        }

        const start = activeInput.selectionStart ?? activeInput.value.length;
        const end = activeInput.selectionEnd ?? activeInput.value.length;
        const currentValue = activeInput.value || '';

        if (key === 'BACKSPACE') {
            if (start === 0 && start === end) {
                return;
            }
            const deleteStart = start === end ? start - 1 : start;
            updateValue(
                activeInput,
                `${currentValue.slice(0, deleteStart)}${currentValue.slice(end)}`,
                Math.max(deleteStart, 0)
            );
            return;
        }

        if (key === 'CLEAR') {
            updateValue(activeInput, '', 0);
            return;
        }

        const nextChar = key === 'SPACE'
            ? ' '
            : (isUppercase ? key.toUpperCase() : key.toLowerCase());

        updateValue(
            activeInput,
            `${currentValue.slice(0, start)}${nextChar}${currentValue.slice(end)}`,
            start + nextChar.length
        );
    };

    const buildKey = (key) => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'fk-key';
        button.textContent = key === 'BACKSPACE' ? '⌫' : key;
        if (['SHIFT', 'BACKSPACE', 'CLEAR'].includes(key)) {
            button.classList.add('fk-action', 'fk-wide');
        }
        if (key === 'SPACE') {
            button.classList.add('fk-space');
            button.textContent = 'Space';
        }
        if (key === 'DONE') {
            button.classList.add('fk-done', 'fk-wide');
        }
        button.addEventListener('click', () => handleKeyPress(key));
        return button;
    };

    const renderKeyboard = () => {
        const root = ensureRoot();
        root.innerHTML = '';
        const rows = KEYBOARD_ROWS[currentLayout] || KEYBOARD_ROWS.alphanumeric;
        rows.forEach((row) => {
            const rowElement = document.createElement('div');
            rowElement.className = 'fk-row';
            row.forEach((key) => {
                rowElement.appendChild(buildKey(key));
            });
            root.appendChild(rowElement);
        });
    };

    const openKeyboard = (element) => {
        activeInput = element;
        currentLayout = detectLayout(element);
        ensureStyle();
        renderKeyboard();
        ensureRoot().classList.add('open');
        document.body.classList.add('finncube-external-keyboard-open');
        hideNativeKeyboard();
        window.setTimeout(() => {
            element.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
            hideNativeKeyboard();
        }, 60);
    };

    const closeKeyboard = () => {
        activeInput = null;
        if (keyboardRoot) {
            keyboardRoot.classList.remove('open');
        }
        document.body.classList.remove('finncube-external-keyboard-open');
        hideNativeKeyboard();
    };

    const handleFocusIn = (event) => {
        const target = event.target;
        if (!isEditableInput(target)) {
            return;
        }
        applyManualPolicy(document);
        openKeyboard(target);
    };

    const handleFocusOut = () => {
        window.setTimeout(() => {
            const nextActive = document.activeElement;
            if (keyboardRoot?.contains(nextActive)) {
                return;
            }
            if (isEditableInput(nextActive)) {
                openKeyboard(nextActive);
                return;
            }
            closeKeyboard();
        }, 120);
    };

    const syncKeyboardWithActiveElement = () => {
        const nextActive = document.activeElement;
        if (isEditableInput(nextActive)) {
            openKeyboard(nextActive);
        }
    };

    const preventTrustedTyping = (event) => {
        const target = event.target;
        if (!activeInput || target !== activeInput || !event.isTrusted) {
            return;
        }
        event.preventDefault();
        event.stopPropagation();
    };

    ensureStyle();
    applyManualPolicy(document);
    document.addEventListener('focusin', handleFocusIn, true);
    document.addEventListener('focusout', handleFocusOut, true);
    document.addEventListener('keydown', preventTrustedTyping, true);
    document.addEventListener('mousedown', hideNativeKeyboard, true);
    document.addEventListener('touchstart', hideNativeKeyboard, { capture: true, passive: true });
    window.addEventListener('focus', syncKeyboardWithActiveElement, true);

    window.setTimeout(syncKeyboardWithActiveElement, 0);

    const observer = new MutationObserver((mutations) => {
        mutations.forEach((mutation) => {
            mutation.addedNodes.forEach((node) => {
                if (node.nodeType !== Node.ELEMENT_NODE) {
                    return;
                }
                if (node.matches?.('input, textarea')) {
                    applyManualPolicy(node.parentNode || document);
                    return;
                }
                applyManualPolicy(node);
            });
        });
    });
    observer.observe(document.documentElement, { childList: true, subtree: true });
})();
