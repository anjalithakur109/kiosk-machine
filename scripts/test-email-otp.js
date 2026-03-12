#!/usr/bin/env node
/* eslint-disable no-console */

const defaultBaseUrl = process.env.EMAIL_OTP_BASE_URL || 'http://localhost:5001';
const email = process.argv[2] || process.env.TEST_EMAIL || 'ravi@fintechcloud.in';
const baseUrl = process.argv[3] || defaultBaseUrl;

async function run() {
    const url = `${baseUrl.replace(/\/$/, '')}/api/send-email-otp`;
    console.log(`Testing email OTP API: ${url}`);
    console.log(`Target email: ${email}`);

    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email })
        });

        const text = await response.text();
        let payload;
        try {
            payload = text ? JSON.parse(text) : {};
        } catch (_e) {
            payload = { raw: text };
        }

        console.log(`HTTP ${response.status}`);
        console.log('Response:', payload);

        if (!response.ok || payload.success === false) {
            process.exitCode = 1;
            return;
        }

        console.log('Email OTP request accepted.');
    } catch (error) {
        console.error('Request failed:', error.message);
        process.exitCode = 1;
    }
}

run();
