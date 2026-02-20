import React, { useState, useEffect, useRef } from 'react';
import './VirtualKeyboard.css';

const VirtualKeyboard = () => {
    const [activeInput, setActiveInput] = useState(null);
    const [isOpen, setIsOpen] = useState(false);
    const [layout, setLayout] = useState('alphanumeric'); // 'alphanumeric' or 'numeric'
    const keyboardRef = useRef(null);

    useEffect(() => {
        const handleFocus = (e) => {
            if (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA') {
                setActiveInput(e.target);
                setIsOpen(true);

                // Decide layout
                const mode = e.target.getAttribute('inputmode');
                const type = e.target.getAttribute('type');
                const name = e.target.getAttribute('name') || '';

                if (mode === 'numeric' || mode === 'tel' || type === 'number' || name.toLowerCase().includes('mobile') || name.toLowerCase().includes('otp') || name.toLowerCase().includes('aadhaar')) {
                    setLayout('numeric');
                } else {
                    setLayout('alphanumeric');
                }
            }
        };

        const handleBlur = (e) => {
            // Delay closing to allow clicking keys
            setTimeout(() => {
                if (document.activeElement.tagName !== 'INPUT' &&
                    document.activeElement.tagName !== 'TEXTAREA' &&
                    !keyboardRef.current?.contains(document.activeElement)) {
                    setIsOpen(false);
                }
            }, 100);
        };

        document.addEventListener('focusin', handleFocus);
        document.addEventListener('focusout', handleBlur);

        return () => {
            document.removeEventListener('focusin', handleFocus);
            document.removeEventListener('focusout', handleBlur);
        };
    }, []);

    const handleKeyClick = (key) => {
        if (!activeInput) return;

        const start = activeInput.selectionStart;
        const end = activeInput.selectionEnd;
        const currentValue = activeInput.value;

        let newValue = currentValue;

        if (key === 'BACKSPACE') {
            newValue = currentValue.substring(0, start - 1) + currentValue.substring(end);
            updateInputValue(activeInput, newValue, start - 1);
        } else if (key === 'CLEAR') {
            newValue = '';
            updateInputValue(activeInput, newValue, 0);
        } else if (key === 'DONE') {
            setIsOpen(false);
            activeInput.blur();
        } else if (key === 'SPACE') {
            newValue = currentValue.substring(0, start) + ' ' + currentValue.substring(end);
            updateInputValue(activeInput, newValue, start + 1);
        } else {
            newValue = currentValue.substring(0, start) + key + currentValue.substring(end);
            updateInputValue(activeInput, newValue, start + key.length);
        }
    };

    const updateInputValue = (input, value, newPos) => {
        // Handle React's value tracking
        const nativeInputValueSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value").set;
        nativeInputValueSetter.call(input, value);

        const event = new Event('input', { bubbles: true });
        input.dispatchEvent(event);

        // Maintain selection
        setTimeout(() => {
            input.focus();
            input.setSelectionRange(newPos, newPos);
        }, 0);
    };

    if (!isOpen) return null;

    const rows = {
        alphanumeric: [
            ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
            ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
            ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
            ['Z', 'X', 'C', 'V', 'B', 'N', 'M', 'BACKSPACE'],
            ['CLEAR', 'SPACE', 'DONE']
        ],
        numeric: [
            ['1', '2', '3'],
            ['4', '5', '6'],
            ['7', '8', '9'],
            ['CLEAR', '0', 'BACKSPACE'],
            ['DONE']
        ]
    };

    return (
        <div
            className={`virtual-keyboard-container ${isOpen ? 'open' : ''}`}
            ref={keyboardRef}
            onMouseDown={(e) => e.preventDefault()} // Prevent losing focus from input
        >
            <button className="keyboard-hide-btn" onClick={() => setIsOpen(false)}>×</button>

            <div className="keyboard-inner">
                {layout === 'numeric' ? (
                    <div className="numeric-layout">
                        {rows.numeric.flat().map((key) => (
                            <button
                                key={key}
                                className={`key ${key.length > 1 ? 'special' : ''} ${key === 'DONE' ? 'action' : ''}`}
                                onClick={() => handleKeyClick(key)}
                            >
                                {key === 'BACKSPACE' ? '⌫' : key}
                            </button>
                        ))}
                    </div>
                ) : (
                    rows.alphanumeric.map((row, i) => (
                        <div key={i} className="keyboard-row">
                            {row.map((key) => (
                                <button
                                    key={key}
                                    className={`key ${key.length > 1 ? 'special' : ''} ${key === 'DONE' ? 'action' : ''} ${key === 'SPACE' ? 'space' : ''}`}
                                    onClick={() => handleKeyClick(key)}
                                >
                                    {key === 'BACKSPACE' ? '⌫' : key}
                                </button>
                            ))}
                        </div>
                    ))
                )}
            </div>
        </div>
    );
};

export default VirtualKeyboard;
