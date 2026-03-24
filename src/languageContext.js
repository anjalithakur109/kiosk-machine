import React, { createContext, useContext, useEffect, useMemo, useState } from 'react';

const STORAGE_KEY = 'app_language';
const LanguageContext = createContext({ language: 'en', setLanguage: () => {} });

const PHRASE_PAIRS = [
  ['Instant Loans', 'à¤‡à¤‚à¤¸à¥à¤Ÿà¥‡à¤‚à¤Ÿ à¤²à¥‹à¤¨'],
  ['for Salaried Professionals', 'à¤¸à¥ˆà¤²à¤°à¥€à¤¡ à¤ªà¥à¤°à¥‹à¤«à¥‡à¤¶à¤¨à¤²à¥à¤¸ à¤•à¥‡ à¤²à¤¿à¤'],
  ['Zero Paperwork. 100% Digital.', 'à¤œà¥€à¤°à¥‹ à¤ªà¥‡à¤ªà¤°à¤µà¤°à¥à¤•à¥¤ 100% à¤¡à¤¿à¤œà¤¿à¤Ÿà¤²à¥¤'],
  ['Apply now', 'à¤…à¤­à¥€ à¤…à¤ªà¥à¤²à¤¾à¤ˆ à¤•à¤°à¥‡à¤‚'],
  ['APPLY NOW', 'à¤…à¤­à¥€ à¤…à¤ªà¥à¤²à¤¾à¤ˆ à¤•à¤°à¥‡à¤‚'],
  ['Lucky Draw', 'à¤²à¤•à¥€ à¤¡à¥à¤°à¥‰'],
  ['Spin & Win!', 'à¤¸à¥à¤ªà¤¿à¤¨ à¤•à¤°à¥‹ à¤”à¤° à¤œà¥€à¤¤à¥‹!'],
  ['Spinning...', 'à¤¸à¥à¤ªà¤¿à¤¨ à¤¹à¥‹ à¤°à¤¹à¤¾ à¤¹à¥ˆ...'],
  ['Reward Locked In', 'à¤°à¤¿à¤µà¥‰à¤°à¥à¤¡ à¤²à¥‰à¤• à¤¹à¥‹ à¤—à¤¯à¤¾'],
  ['Spin Now', 'à¤…à¤­à¥€ à¤¸à¥à¤ªà¤¿à¤¨ à¤•à¤°à¥‡à¤‚'],
  ['You won:', 'à¤†à¤ªà¤¨à¥‡ à¤œà¥€à¤¤à¤¾:'],
  ['You Won!', 'à¤¬à¤§à¤¾à¤ˆ à¤¹à¥‹!'],
  ['Your reward is applied automatically.', 'à¤†à¤ªà¤•à¤¾ à¤°à¤¿à¤µà¥‰à¤°à¥à¤¡ à¤…à¤ªà¤¨à¥‡ à¤†à¤ª à¤²à¤¾à¤—à¥‚ à¤¹à¥‹ à¤—à¤¯à¤¾ à¤¹à¥ˆà¥¤'],
  ['Apply for a loan to redeem it!', 'à¤‡à¤¸à¥‡ à¤ªà¤¾à¤¨à¥‡ à¤•à¥‡ à¤²à¤¿à¤ à¤²à¥‹à¤¨ à¤…à¤ªà¥à¤²à¤¾à¤ˆ à¤•à¤°à¥‡à¤‚!'],

  ['Up to â‚¹', 'à¤…à¤§à¤¿à¤•à¤¤à¤® â‚¹'],
  ['Up to Ã¢â€šÂ¹', 'à¤…à¤§à¤¿à¤•à¤¤à¤® â‚¹'],
  ['Up To Pre-approved Credit Line', 'à¤…à¤§à¤¿à¤•à¤¤à¤® à¤ªà¥à¤°à¥€-à¤…à¤ªà¥à¤°à¥‚à¤µà¥à¤¡ à¤•à¥à¤°à¥‡à¤¡à¤¿à¤Ÿ à¤²à¤¾à¤‡à¤¨'],
  ['Your profile is verified and ready. Continue from the next milestone or review your repayment status.', 'à¤†à¤ªà¤•à¥€ à¤ªà¥à¤°à¥‹à¤«à¤¾à¤‡à¤² à¤µà¥‡à¤°à¤¿à¤«à¤¾à¤‡à¤¡ à¤¹à¥ˆ à¤”à¤° à¤¤à¥ˆà¤¯à¤¾à¤° à¤¹à¥ˆà¥¤ à¤…à¤—à¤²à¥‡ à¤šà¤°à¤£ à¤¸à¥‡ à¤œà¤¾à¤°à¥€ à¤°à¤–à¥‡à¤‚ à¤¯à¤¾ à¤…à¤ªà¤¨à¥€ à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤¸à¥à¤¥à¤¿à¤¤à¤¿ à¤¦à¥‡à¤–à¥‡à¤‚à¥¤'],
  ['Continue Journey â†’', 'à¤œà¤¾à¤°à¥€ à¤°à¤–à¥‡à¤‚ à¤¯à¤¾à¤¤à¥à¤°à¤¾ â†’'],
  ['Continue Journey Ã¢â€ â€™', 'à¤œà¤¾à¤°à¥€ à¤°à¤–à¥‡à¤‚ à¤¯à¤¾à¤¤à¥à¤°à¤¾ â†’'],
  ['View Profile', 'à¤ªà¥à¤°à¥‹à¤«à¤¾à¤‡à¤² à¤¦à¥‡à¤–à¥‡à¤‚'],
  ['KYC Status: Verified', 'KYC à¤¸à¥à¤¥à¤¿à¤¤à¤¿: à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤'],
  ['Journey Progress', 'à¤¯à¤¾à¤¤à¥à¤°à¤¾ à¤ªà¥à¤°à¤—à¤¤à¤¿'],
  ['Step', 'à¤¸à¥à¤Ÿà¥‡à¤ª'],
  ['Mobile OTP Verified', 'à¤®à¥‹à¤¬à¤¾à¤‡à¤² à¤“à¤Ÿà¥€à¤ªà¥€ à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤'],
  ['Login authentication completed', 'à¤²à¥‰à¤—à¤¿à¤¨ à¤ªà¥à¤°à¤®à¤¾à¤£à¥€à¤•à¤°à¤£ à¤ªà¥‚à¤°à¤¾ à¤¹à¥à¤†'],
  ['PAN Verified', 'à¤ªà¥ˆà¤¨ à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤'],
  ['Identity verified successfully', 'à¤ªà¤¹à¤šà¤¾à¤¨ à¤¸à¤«à¤²à¤¤à¤¾à¤ªà¥‚à¤°à¥à¤µà¤• à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤'],
  ['KYC Completion', 'KYC à¤ªà¥‚à¤°à¥à¤£à¤¤à¤¾'],
  ['Aadhaar OTP and selfie verification', 'à¤†à¤§à¤¾à¤° à¤“à¤Ÿà¥€à¤ªà¥€ à¤”à¤° à¤¸à¥‡à¤²à¥à¤«à¥€ à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¨'],
  ['Loan Offer Selection', 'à¤²à¥‹à¤¨ à¤‘à¤«à¤° à¤šà¤¯à¤¨'],
  ['Choose amount and tenure', 'à¤°à¤¾à¤¶à¤¿ à¤”à¤° à¤…à¤µà¤§à¤¿ à¤šà¥à¤¨à¥‡à¤‚'],
  ['Disbursement', 'à¤¡à¤¿à¤¸à¥à¤¬à¤°à¥à¤¸à¤®à¥‡à¤‚à¤Ÿ'],
  ['Amount credited to your bank account', 'à¤°à¤¾à¤¶à¤¿ à¤†à¤ªà¤•à¥‡ à¤¬à¥ˆà¤‚à¤• à¤–à¤¾à¤¤à¥‡ à¤®à¥‡à¤‚ à¤œà¤®à¤¾ à¤•à¥€ à¤—à¤ˆ'],
  ['Credit Score', 'à¤•à¥à¤°à¥‡à¤¡à¤¿à¤Ÿ à¤¸à¥à¤•à¥‹à¤°'],
  ['Profile Completion', 'à¤ªà¥à¤°à¥‹à¤«à¤¾à¤‡à¤² à¤ªà¥‚à¤°à¥à¤£à¤¤à¤¾'],
  ['KYC in progress', 'KYC à¤ªà¥à¤°à¤—à¤¤à¤¿ à¤®à¥‡à¤‚'],
  ['PAN done, KYC pending', 'PAN à¤ªà¥‚à¤°à¤¾, KYC à¤²à¤‚à¤¬à¤¿à¤¤'],
  ['Active Loans', 'à¤¸à¤•à¥à¤°à¤¿à¤¯ à¤²à¥‹à¤¨'],
  ['Repayment available', 'à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤‰à¤ªà¤²à¤¬à¥à¤§'],
  ['No active liabilities', 'à¤•à¥‹à¤ˆ à¤¸à¤•à¥à¤°à¤¿à¤¯ à¤¦à¥‡à¤¨à¤¦à¤¾à¤°à¥€ à¤¨à¤¹à¥€à¤‚'],
  ['Next Milestone', 'à¤…à¤—à¤²à¤¾ à¤šà¤°à¤£'],
  ['Offer Select', 'à¤‘à¤«à¤° à¤šà¥à¤¨à¥‡à¤‚'],
  ['Complete KYC', 'KYC à¤ªà¥‚à¤°à¤¾ à¤•à¤°à¥‡à¤‚'],
  ['Verify Aadhaar to continue', 'à¤œà¤¾à¤°à¥€ à¤°à¤–à¤¨à¥‡ à¤•à¥‡ à¤²à¤¿à¤ à¤†à¤§à¤¾à¤° à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤ à¤•à¤°à¥‡à¤‚'],
  ['Quick Access', 'à¤¤à¥à¤µà¤°à¤¿à¤¤ à¤ªà¤¹à¥à¤‚à¤š'],
  ['Quick Actions', 'à¤¤à¥à¤µà¤°à¤¿à¤¤ à¤•à¥à¤°à¤¿à¤¯à¤¾à¤à¤‚'],
  ['2 shortcuts', '2 à¤¶à¥‰à¤°à¥à¤Ÿà¤•à¤Ÿ'],
  ['No Active Loan', 'à¤•à¥‹à¤ˆ à¤¸à¤•à¥à¤°à¤¿à¤¯ à¤²à¥‹à¤¨ à¤¨à¤¹à¥€à¤‚'],
  ['View repayment amount and continue to PayU hosted checkout.', 'à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤°à¤¾à¤¶à¤¿ à¤¦à¥‡à¤–à¥‡à¤‚ à¤”à¤° PayU hosted checkout à¤ªà¤° à¤œà¤¾à¤°à¥€ à¤°à¤–à¥‡à¤‚à¥¤'],
  ['Help & Support', 'à¤®à¤¦à¤¦ à¤”à¤° à¤¸à¤¹à¤¾à¤¯à¤¤à¤¾'],
  ['Connect with assistance anytime', 'à¤•à¤­à¥€ à¤­à¥€ à¤¸à¤¹à¤¾à¤¯à¤¤à¤¾ à¤¸à¥‡ à¤œà¥à¤¡à¤¼à¥‡à¤‚'],
  ['Account Snapshot', 'à¤–à¤¾à¤¤à¤¾ à¤¸à¤¾à¤°à¤¾à¤‚à¤¶'],
  ["Today's Overview", 'à¤†à¤œ à¤•à¤¾ à¤…à¤µà¤²à¥‹à¤•à¤¨'],
  ['Ready', 'à¤¤à¥ˆà¤¯à¤¾à¤°'],
  ['Login verified', 'à¤²à¥‰à¤—à¤¿à¤¨ à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤'],
  ['Your mobile OTP and PAN details are available in this session.', 'à¤‡à¤¸ à¤¸à¤¤à¥à¤° à¤®à¥‡à¤‚ à¤†à¤ªà¤•à¤¾ à¤®à¥‹à¤¬à¤¾à¤‡à¤² OTP à¤”à¤° PAN à¤µà¤¿à¤µà¤°à¤£ à¤‰à¤ªà¤²à¤¬à¥à¤§ à¤¹à¥ˆà¥¤'],
  ['Pre-approved amount', 'à¤ªà¥à¤°à¥€-à¤…à¤ªà¥à¤°à¥‚à¤µà¥à¤¡ à¤°à¤¾à¤¶à¤¿'],
  ['is ready for the next stage.', 'à¤…à¤—à¤²à¥‡ à¤šà¤°à¤£ à¤•à¥‡ à¤²à¤¿à¤ à¤¤à¥ˆà¤¯à¤¾à¤° à¤¹à¥ˆà¥¤'],
  ['Repayment status', 'à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤¸à¥à¤¥à¤¿à¤¤à¤¿'],
  ['No active liabilities are currently visible.', 'à¤«à¤¿à¤²à¤¹à¤¾à¤² à¤•à¥‹à¤ˆ à¤¸à¤•à¥à¤°à¤¿à¤¯ à¤¦à¥‡à¤¨à¤¦à¤¾à¤°à¥€ à¤¦à¤¿à¤–à¤¾à¤ˆ à¤¨à¤¹à¥€à¤‚ à¤¦à¥‡ à¤°à¤¹à¥€ à¤¹à¥ˆà¥¤'],
  ['Welcome back,', 'à¤¸à¥à¤µà¤¾à¤—à¤¤ à¤µà¤¾à¤ªà¤¸,'],
  ['Financial freedom is just a click away.', 'à¤µà¤¿à¤¤à¥à¤¤à¥€à¤¯ à¤†à¤œà¤¾à¤¦à¥€ à¤¬à¤¸ à¤à¤• à¤•à¥à¤²à¤¿à¤• à¤¦à¥‚à¤° à¤¹à¥ˆà¥¤'],

  ['Congratulations,', 'à¤¬à¤§à¤¾à¤ˆ à¤¹à¥‹,'],
  ['We have something special for you.', 'à¤¹à¤®à¤¾à¤°à¥‡ à¤ªà¤¾à¤¸ à¤†à¤ªà¤•à¥‡ à¤²à¤¿à¤ à¤•à¥à¤› à¤–à¤¾à¤¸ à¤¹à¥ˆà¥¤'],
  ['Up To Pre-approved Loan Limit', 'à¤…à¤§à¤¿à¤•à¤¤à¤® à¤ªà¥à¤°à¥€-à¤…à¤ªà¥à¤°à¥‚à¤µà¥à¤¡ à¤²à¥‹à¤¨ à¤²à¤¿à¤®à¤¿à¤Ÿ'],
  ['Instant Disbursement Available', 'à¤¤à¥à¤°à¤‚à¤¤ à¤¡à¤¿à¤¸à¥à¤¬à¤°à¥à¤¸à¤®à¥‡à¤‚à¤Ÿ à¤‰à¤ªà¤²à¤¬à¥à¤§'],
  ['Awesome! Check My Offer â†’', 'à¤¶à¤¾à¤¨à¤¦à¤¾à¤°! à¤®à¥‡à¤°à¤¾ à¤‘à¤«à¤° à¤¦à¥‡à¤–à¥‡à¤‚ â†’'],
  ['Awesome! Check My Offer Ã¢â€ â€™', 'à¤¶à¤¾à¤¨à¤¦à¤¾à¤°! à¤®à¥‡à¤°à¤¾ à¤‘à¤«à¤° à¤¦à¥‡à¤–à¥‡à¤‚ â†’'],
  ['Confirm Logout', 'à¤²à¥‰à¤—à¤†à¤‰à¤Ÿ à¤•à¥€ à¤ªà¥à¤·à¥à¤Ÿà¤¿ à¤•à¤°à¥‡à¤‚'],
  ['Do you want to log out from this session?', 'à¤•à¥à¤¯à¤¾ à¤†à¤ª à¤‡à¤¸ à¤¸à¤¤à¥à¤° à¤¸à¥‡ à¤²à¥‰à¤—à¤†à¤‰à¤Ÿ à¤•à¤°à¤¨à¤¾ à¤šà¤¾à¤¹à¤¤à¥‡ à¤¹à¥ˆà¤‚?'],
  ['Cancel', 'à¤°à¤¦à¥à¤¦ à¤•à¤°à¥‡à¤‚'],
  ['Logout', 'à¤²à¥‰à¤—à¤†à¤‰à¤Ÿ'],

  ['Get Started', 'à¤¶à¥à¤°à¥‚ à¤•à¤°à¥‡à¤‚'],
  ['Quick verify to check your limit.', 'à¤œà¤²à¥à¤¦à¥€ à¤µà¥‡à¤°à¤¿à¤«à¤¾à¤ˆ à¤•à¤°à¥‡à¤‚ à¤”à¤° à¤…à¤ªà¤¨à¥€ à¤²à¤¿à¤®à¤¿à¤Ÿ à¤¦à¥‡à¤–à¥‡à¤‚à¥¤'],
  ['Trouble Logging in?', 'à¤²à¥‰à¤—à¤¿à¤¨ à¤®à¥‡à¤‚ à¤¦à¤¿à¤•à¥à¤•à¤¤?'],
  ['Trouble Logging In?', 'à¤²à¥‰à¤—à¤¿à¤¨ à¤®à¥‡à¤‚ à¤¦à¤¿à¤•à¥à¤•à¤¤?'],
  ["Submit your details and we'll help you get back in.", 'à¤…à¤ªà¤¨à¥€ à¤¡à¤¿à¤Ÿà¥‡à¤²à¥à¤¸ à¤­à¤°à¥‡à¤‚, à¤¹à¤® à¤†à¤ªà¤•à¥‹ à¤¦à¥‹à¤¬à¤¾à¤°à¤¾ à¤²à¥‰à¤—à¤¿à¤¨ à¤®à¥‡à¤‚ à¤®à¤¦à¤¦ à¤•à¤°à¥‡à¤‚à¤—à¥‡à¥¤'],
  ['FinnCube Technologies', 'à¤«à¤¿à¤¨à¤•à¥à¤¯à¥‚à¤¬ à¤Ÿà¥‡à¤•à¥à¤¨à¥‹à¤²à¥‰à¤œà¥€à¤œ'],
  ['FINNCUBE TECHNOLOGIES', 'à¤«à¤¿à¤¨à¤•à¥à¤¯à¥‚à¤¬ à¤Ÿà¥‡à¤•à¥à¤¨à¥‹à¤²à¥‰à¤œà¥€à¤œ'],
  ['Back to Start', 'à¤¶à¥à¤°à¥à¤†à¤¤ à¤ªà¤° à¤µà¤¾à¤ªà¤¸ à¤œà¤¾à¤à¤‚'],
  ['Contact Number', 'à¤¸à¤‚à¤ªà¤°à¥à¤• à¤¨à¤‚à¤¬à¤°'],
  ['Email Address', 'à¤ˆà¤®à¥‡à¤² à¤ªà¤¤à¤¾'],
  ['Describe the Issue', 'à¤¸à¤®à¤¸à¥à¤¯à¤¾ à¤¬à¤¤à¤¾à¤à¤‚'],
  ["Tell us what's happening...", 'à¤…à¤ªà¤¨à¥€ à¤¸à¤®à¤¸à¥à¤¯à¤¾ à¤²à¤¿à¤–à¥‡à¤‚...'],
  ['Submit Complaint', 'à¤¶à¤¿à¤•à¤¾à¤¯à¤¤ à¤¸à¤¬à¤®à¤¿à¤Ÿ à¤•à¤°à¥‡à¤‚'],
  ['Submitting...', 'à¤¸à¤¬à¤®à¤¿à¤Ÿ à¤¹à¥‹ à¤°à¤¹à¤¾ à¤¹à¥ˆ...'],
  ['Check Eligibility', 'à¤ªà¤¾à¤¤à¥à¤°à¤¤à¤¾ à¤œà¤¾à¤‚à¤šà¥‡à¤‚'],
  ['Enter your details to check loan eligibility.', 'à¤²à¥‹à¤¨ à¤ªà¤¾à¤¤à¥à¤°à¤¤à¤¾ à¤œà¤¾à¤‚à¤šà¤¨à¥‡ à¤•à¥‡ à¤²à¤¿à¤ à¤…à¤ªà¤¨à¥€ à¤œà¤¾à¤¨à¤•à¤¾à¤°à¥€ à¤¦à¤°à¥à¤œ à¤•à¤°à¥‡à¤‚à¥¤'],
  ['Enter OTP', 'OTP à¤¦à¤°à¥à¤œ à¤•à¤°à¥‡à¤‚'],
  ['Aadhaar Number', 'à¤†à¤§à¤¾à¤° à¤¨à¤‚à¤¬à¤°'],
  ['Checking Eligibility...', 'à¤ªà¤¾à¤¤à¥à¤°à¤¤à¤¾ à¤œà¤¾à¤‚à¤šà¥€ à¤œà¤¾ à¤°à¤¹à¥€ à¤¹à¥ˆ...'],
  ['Eligibility', 'à¤ªà¤¾à¤¤à¥à¤°à¤¤à¤¾'],
  ['Eligible', 'à¤ªà¤¾à¤¤à¥à¤°'],
  ['Needs Review', 'à¤¸à¤®à¥€à¤•à¥à¤·à¤¾ à¤†à¤µà¤¶à¥à¤¯à¤•'],
  ['Inquiry Ref', 'à¤‡à¤‚à¤•à¥à¤µà¤¾à¤¯à¤°à¥€ à¤°à¥‡à¤«à¤°à¥‡à¤‚à¤¸'],
  ['Status', 'à¤¸à¥à¤¥à¤¿à¤¤à¤¿'],
  ['Dashboard', 'à¤¡à¥ˆà¤¶à¤¬à¥‹à¤°à¥à¤¡'],
  ['My Loans', 'à¤®à¥‡à¤°à¥‡ à¤²à¥‹à¤¨'],
  ['Repayment Service', 'à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤¸à¥‡à¤µà¤¾'],
  ['Profile', 'à¤ªà¥à¤°à¥‹à¤«à¤¾à¤‡à¤²'],
  ['Settings', 'à¤¸à¥‡à¤Ÿà¤¿à¤‚à¤—à¥à¤¸'],
  ['Log Out', 'à¤²à¥‰à¤— à¤†à¤‰à¤Ÿ'],

  ['Payment successful', 'à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤¸à¤«à¤²'],
  ['Payment failed', 'à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤…à¤¸à¤«à¤²'],
  ['Your repayment request has been received.', 'à¤†à¤ªà¤•à¥€ à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤°à¤¿à¤•à¥à¤µà¥‡à¤¸à¥à¤Ÿ à¤ªà¥à¤°à¤¾à¤ªà¥à¤¤ à¤¹à¥‹ à¤—à¤ˆ à¤¹à¥ˆà¥¤'],
  ['The repayment could not be completed.', 'à¤°à¥€à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ à¤ªà¥‚à¤°à¥€ à¤¨à¤¹à¥€à¤‚ à¤¹à¥‹ à¤¸à¤•à¥€à¥¤'],
  ['Transaction ID:', 'à¤Ÿà¥à¤°à¤¾à¤‚à¤œà¥ˆà¤•à¥à¤¶à¤¨ à¤†à¤ˆà¤¡à¥€:'],
  ['Loan ID:', 'à¤²à¥‹à¤¨ à¤†à¤ˆà¤¡à¥€:'],
  ['Reason:', 'à¤•à¤¾à¤°à¤£:'],
  ['Back to Dashboard', 'à¤¡à¥ˆà¤¶à¤¬à¥‹à¤°à¥à¤¡ à¤ªà¤° à¤µà¤¾à¤ªà¤¸ à¤œà¤¾à¤à¤‚'],

  ['Loan Summary', 'à¤²à¥‹à¤¨ à¤¸à¤¾à¤°à¤¾à¤‚à¤¶'],
  ['Processing Fee', 'à¤ªà¥à¤°à¥‹à¤¸à¥‡à¤¸à¤¿à¤‚à¤— à¤«à¥€à¤¸'],
  ['Final Disbursement Amount', 'à¤…à¤‚à¤¤à¤¿à¤® à¤¡à¤¿à¤¸à¥à¤¬à¤°à¥à¤¸à¤² à¤°à¤¾à¤¶à¤¿'],
  ['Penny Drop Verification', 'à¤ªà¥‡à¤¨à¥€ à¤¡à¥à¤°à¥‰à¤ª à¤µà¥‡à¤°à¤¿à¤«à¤¿à¤•à¥‡à¤¶à¤¨'],
  ['Ready for Disbursement', 'à¤¡à¤¿à¤¸à¥à¤¬à¤°à¥à¤¸à¤®à¥‡à¤‚à¤Ÿ à¤•à¥‡ à¤²à¤¿à¤ à¤¤à¥ˆà¤¯à¤¾à¤°'],
  ['Please ensure a clean background and no other people in the frame for your selfie.', 'à¤•à¥ƒà¤ªà¤¯à¤¾ à¤¸à¥‡à¤²à¥à¤«à¥€ à¤•à¥‡ à¤²à¤¿à¤ à¤¸à¤¾à¤« à¤¬à¥ˆà¤•à¤—à¥à¤°à¤¾à¤‰à¤‚à¤¡ à¤°à¤–à¥‡à¤‚ à¤”à¤° à¤«à¥à¤°à¥‡à¤® à¤®à¥‡à¤‚ à¤•à¥‹à¤ˆ à¤…à¤¨à¥à¤¯ à¤µà¥à¤¯à¤•à¥à¤¤à¤¿ à¤¨ à¤¹à¥‹à¥¤'],
  ['Please provide the consent to continue.', 'à¤œà¤¾à¤°à¥€ à¤°à¤–à¤¨à¥‡ à¤•à¥‡ à¤²à¤¿à¤ à¤•à¥ƒà¤ªà¤¯à¤¾ à¤¸à¤¹à¤®à¤¤à¤¿ à¤¦à¥‡à¤‚à¥¤'],
  ['Please fetch verified e-Aadhaar details from Digilocker before continuing.', 'à¤œà¤¾à¤°à¥€ à¤°à¤–à¤¨à¥‡ à¤¸à¥‡ à¤ªà¤¹à¤²à¥‡ à¤•à¥ƒà¤ªà¤¯à¤¾ à¤¡à¤¿à¤œà¤¿à¤²à¥‰à¤•à¤° à¤¸à¥‡ à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¿à¤¤ e-à¤†à¤§à¤¾à¤° à¤µà¤¿à¤µà¤°à¤£ à¤ªà¥à¤°à¤¾à¤ªà¥à¤¤ à¤•à¤°à¥‡à¤‚à¥¤'],
  ['Email verification failed. Please retry.', 'à¤ˆà¤®à¥‡à¤² à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¨ à¤…à¤¸à¤«à¤² à¤¹à¥à¤†à¥¤ à¤•à¥ƒà¤ªà¤¯à¤¾ à¤ªà¥à¤¨à¤ƒ à¤ªà¥à¤°à¤¯à¤¾à¤¸ à¤•à¤°à¥‡à¤‚à¥¤'],
  ['Loan ID not found. Please retry verification step.', 'à¤²à¥‹à¤¨ à¤†à¤ˆà¤¡à¥€ à¤¨à¤¹à¥€à¤‚ à¤®à¤¿à¤²à¥€à¥¤ à¤•à¥ƒà¤ªà¤¯à¤¾ à¤¸à¤¤à¥à¤¯à¤¾à¤ªà¤¨ à¤šà¤°à¤£ à¤¦à¥‹à¤¬à¤¾à¤°à¤¾ à¤•à¤°à¥‡à¤‚à¥¤'],
  ['Sanction letter sent to your email address.', 'à¤¸à¥ˆà¤‚à¤•à¥à¤¶à¤¨ à¤²à¥‡à¤Ÿà¤° à¤†à¤ªà¤•à¥‡ à¤ˆà¤®à¥‡à¤² à¤ªà¤¤à¥‡ à¤ªà¤° à¤­à¥‡à¤œ à¤¦à¤¿à¤¯à¤¾ à¤—à¤¯à¤¾ à¤¹à¥ˆà¥¤'],
  ['Unable to send sanction letter email. Please try again.', 'à¤¸à¥ˆà¤‚à¤•à¥à¤¶à¤¨ à¤²à¥‡à¤Ÿà¤° à¤ˆà¤®à¥‡à¤² à¤­à¥‡à¤œà¤¨à¥‡ à¤®à¥‡à¤‚ à¤…à¤¸à¤®à¤°à¥à¤¥à¥¤ à¤•à¥ƒà¤ªà¤¯à¤¾ à¤«à¤¿à¤° à¤ªà¥à¤°à¤¯à¤¾à¤¸ à¤•à¤°à¥‡à¤‚à¥¤'],

  ['Please provide a valid mobile number.', 'कृपया एक वैध मोबाइल नंबर दर्ज करें।'],
  ['Please fill in PAN, Mobile and Verify OTP.', 'कृपया PAN, मोबाइल भरें और OTP सत्यापित करें।'],
  ['Please enter a valid 10-digit PAN Number.', 'कृपया वैध 10-अक्षर का PAN नंबर दर्ज करें।'],
  ['Login failed.', 'लॉगिन असफल हुआ।'],
  ['Server connection failed.', 'सर्वर कनेक्शन असफल हुआ।'],
  ['Mobile number verified. Please complete your profile.', 'मोबाइल नंबर सत्यापित हुआ। कृपया अपनी प्रोफाइल पूरी करें।'],
  ['Please enter a valid 10-digit mobile number.', 'कृपया वैध 10-अंकों का मोबाइल नंबर दर्ज करें।'],
  ['Aadhaar number must be 12 digits.', 'आधार नंबर 12 अंकों का होना चाहिए।'],
  ['PAN number must be 10 characters.', 'PAN नंबर 10 अक्षरों का होना चाहिए।'],
  ['Please verify OTP first.', 'कृपया पहले OTP सत्यापित करें।'],
  ['Unable to check eligibility right now.', 'अभी पात्रता जांचना संभव नहीं है।'],
  ['Please enter a valid PAN number.', 'कृपया वैध PAN नंबर दर्ज करें।'],
  ['Unable to submit complaint.', 'शिकायत सबमिट नहीं हो सकी।'],
  ['Your complaint has been registered.', 'आपकी शिकायत दर्ज हो गई है।'],
  ['Enter your 10-digit mobile number', 'अपना 10-अंकों का मोबाइल नंबर दर्ज करें'],
  ['Enter your registered email', 'अपना पंजीकृत ईमेल दर्ज करें'],
  ['Enter your 10-character PAN', 'अपना 10-अक्षर का PAN दर्ज करें'],
  ['Sign PDF', 'PDF साइन करें'],
  ['Generate Certificate ID', 'सर्टिफिकेट आईडी बनाएं'],
  ['Upload, sign, and fetch the signed PDF URL', 'PDF अपलोड करें, साइन करें और signed PDF URL प्राप्त करें'],
  ['PDF file', 'PDF फाइल'],
  ['Certificate ID', 'सर्टिफिकेट आईडी'],
  ['Signature option', 'सिग्नेचर विकल्प'],
  ['Signer name', 'साइनर नाम'],
  ['Signer designation', 'साइनर पदनाम'],
  ['Page No', 'पेज नंबर'],
  ['Certificate type', 'सर्टिफिकेट प्रकार'],
  ['Position', 'स्थिति'],
  ['Height', 'ऊंचाई'],
  ['Width', 'चौड़ाई'],
  ['File TTL', 'फाइल TTL'],
  ['X coordinate', 'X निर्देशांक'],
  ['Y coordinate', 'Y निर्देशांक'],
  ['Signing...', 'साइन हो रहा है...'],
  ['Generating...', 'बनाया जा रहा है...'],
  ['Signed PDF URL', 'Signed PDF URL'],
  ['Profile Verified', 'प्रोफाइल सत्यापित'],
  ['Bank Details', 'बैंक विवरण'],
  ['Loan Selection', 'लोन चयन'],
  ['Selfie KYC', 'सेल्फी KYC'],
  ['OTP Verification', 'OTP सत्यापन'],
  ['Penny Drop', 'पेनी ड्रॉप'],
  ['Verify Account & Continue →', 'खाता सत्यापित करें और जारी रखें →'],
  ['Verify Selfie →', 'सेल्फी सत्यापित करें →'],
  ['Please Capture Selfie', 'कृपया सेल्फी लें'],
  ['Verifying Details...', 'विवरण सत्यापित हो रहा है...'],
  ['Confirm & Review Disbursal →', 'पुष्टि करें और डिस्बर्सल समीक्षा करें →'],
  ['eSign Sanction Letter & Verify Account →', 'सैंक्शन लेटर eSign करें और खाता सत्यापित करें →'],
  ['Processing Disbursal...', 'डिस्बर्सल प्रक्रिया में...'],
  ['Disburse All Amount Now →', 'अभी पूरी राशि डिस्बर्स करें →'],
  ['Total Amount to be Disbursed', 'कुल डिस्बर्स होने वाली राशि'],
  ['Checking Bank Status...', 'बैंक स्थिति जांची जा रही है...'],
  ['Initiating ₹1 Transfer...', '₹1 ट्रांसफर शुरू किया जा रहा है...'],
  ['Verifying Account Name...', 'खाते का नाम सत्यापित किया जा रहा है...'],
  ['Sanctioned Loan Amount', 'स्वीकृत लोन राशि'],
  ['GST on Processing Fee (18%)', 'प्रोसेसिंग फीस पर GST (18%)'],  ['Language', 'à¤­à¤¾à¤·à¤¾'],
  ['English', 'English'],
  ['Hindi', 'Hindi'],
  ['Consent', 'à¤¸à¤¹à¤®à¤¤à¤¿'],
  ['I consent to data processing and credit assessment.', 'à¤®à¥ˆà¤‚ à¤¡à¥‡à¤Ÿà¤¾ à¤ªà¥à¤°à¥‹à¤¸à¥‡à¤¸à¤¿à¤‚à¤— à¤”à¤° à¤•à¥à¤°à¥‡à¤¡à¤¿à¤Ÿ à¤…à¤¸à¥‡à¤¸à¤®à¥‡à¤‚à¤Ÿ à¤•à¥‡ à¤²à¤¿à¤ à¤¸à¤¹à¤®à¤¤ à¤¹à¥‚à¤‚à¥¤'],
  ['I consent to Digilocker e-Aadhaar verification and data processing.', 'à¤®à¥ˆà¤‚ à¤¡à¤¿à¤œà¤¿à¤²à¥‰à¤•à¤° e-à¤†à¤§à¤¾à¤° à¤µà¥‡à¤°à¤¿à¤«à¤¿à¤•à¥‡à¤¶à¤¨ à¤”à¤° à¤¡à¥‡à¤Ÿà¤¾ à¤ªà¥à¤°à¥‹à¤¸à¥‡à¤¸à¤¿à¤‚à¤— à¤•à¥‡ à¤²à¤¿à¤ à¤¸à¤¹à¤®à¤¤ à¤¹à¥‚à¤‚à¥¤']
];

const WORD_PAIRS = [
  ['welcome', 'à¤¸à¥à¤µà¤¾à¤—à¤¤'],
  ['back', 'à¤µà¤¾à¤ªà¤¸'],
  ['financial', 'à¤µà¤¿à¤¤à¥à¤¤à¥€à¤¯'],
  ['freedom', 'à¤†à¤œà¤¾à¤¦à¥€'],
  ['click', 'à¤•à¥à¤²à¤¿à¤•'],
  ['mobile', 'à¤®à¥‹à¤¬à¤¾à¤‡à¤²'],
  ['number', 'à¤¨à¤‚à¤¬à¤°'],
  ['verify', 'à¤µà¥‡à¤°à¤¿à¤«à¤¾à¤ˆ'],
  ['verification', 'à¤µà¥‡à¤°à¤¿à¤«à¤¿à¤•à¥‡à¤¶à¤¨'],
  ['otp', 'à¤“à¤Ÿà¥€à¤ªà¥€'],
  ['send', 'à¤­à¥‡à¤œà¥‡à¤‚'],
  ['resend', 'à¤¦à¥‹à¤¬à¤¾à¤°à¤¾ à¤­à¥‡à¤œà¥‡à¤‚'],
  ['continue', 'à¤œà¤¾à¤°à¥€ à¤°à¤–à¥‡à¤‚'],
  ['loan', 'à¤²à¥‹à¤¨'],
  ['loans', 'à¤²à¥‹à¤¨'],
  ['amount', 'à¤°à¤¾à¤¶à¤¿'],
  ['eligible', 'à¤ªà¤¾à¤¤à¥à¤°'],
  ['eligibility', 'à¤ªà¤¾à¤¤à¥à¤°à¤¤à¤¾'],
  ['status', 'à¤¸à¥à¤¥à¤¿à¤¤à¤¿'],
  ['reason', 'à¤•à¤¾à¤°à¤£'],
  ['transaction', 'à¤Ÿà¥à¤°à¤¾à¤‚à¤œà¥ˆà¤•à¥à¤¶à¤¨'],
  ['profile', 'à¤ªà¥à¤°à¥‹à¤«à¤¾à¤‡à¤²'],
  ['summary', 'à¤¸à¤¾à¤°à¤¾à¤‚à¤¶'],
  ['payment', 'à¤ªà¥‡à¤®à¥‡à¤‚à¤Ÿ'],
  ['success', 'à¤¸à¤«à¤²'],
  ['failed', 'à¤…à¤¸à¤«à¤²'],
  ['submit', 'à¤¸à¤¬à¤®à¤¿à¤Ÿ'],
  ['complaint', 'à¤¶à¤¿à¤•à¤¾à¤¯à¤¤'],
  ['contact', 'à¤¸à¤‚à¤ªà¤°à¥à¤•'],
  ['email', 'à¤ˆà¤®à¥‡à¤²'],
  ['address', 'à¤ªà¤¤à¤¾'],
  ['settings', 'à¤¸à¥‡à¤Ÿà¤¿à¤‚à¤—à¥à¤¸'],
  ['logout', 'à¤²à¥‰à¤— à¤†à¤‰à¤Ÿ'],
  ['close', 'à¤¬à¤‚à¤¦ à¤•à¤°à¥‡à¤‚'],
  ['language', 'à¤­à¤¾à¤·à¤¾'],
  ['english', 'à¤‡à¤‚à¤—à¥à¤²à¤¿à¤¶'],
  ['hindi', 'à¤¹à¤¿à¤‚à¤¦à¥€'],
  ['consent', 'à¤¸à¤¹à¤®à¤¤à¤¿'],
  ['processing', 'à¤ªà¥à¤°à¥‹à¤¸à¥‡à¤¸à¤¿à¤‚à¤—'],
  ['disbursement', 'à¤¡à¤¿à¤¸à¥à¤¬à¤°à¥à¤¸à¤®à¥‡à¤‚à¤Ÿ'],
  ['dashboard', 'à¤¡à¥ˆà¤¶à¤¬à¥‹à¤°à¥à¤¡'],
  ['journey', 'à¤¯à¤¾à¤¤à¥à¤°à¤¾'],
  ['progress', 'à¤ªà¥à¤°à¤—à¤¤à¤¿'],
  ['step', 'à¤¸à¥à¤Ÿà¥‡à¤ª'],
  ['score', 'à¤¸à¥à¤•à¥‹à¤°'],
  ['credit', 'à¤•à¥à¤°à¥‡à¤¡à¤¿à¤Ÿ'],
  ['inquiry', 'à¤‡à¤‚à¤•à¥à¤µà¤¾à¤¯à¤°à¥€']
];

function repairMojibake(value) {
  if (typeof value !== 'string' || !value) return value;
  if (!/[ÃƒÃ‚Ã Â¤]/.test(value)) return value;

  let current = value;
  for (let i = 0; i < 3; i += 1) {
    try {
      const bytes = Uint8Array.from(Array.from(current).map((char) => char.charCodeAt(0) & 0xff));
      const decoded = new TextDecoder('utf-8').decode(bytes);
      if (!decoded || decoded === current) break;
      current = decoded;
    } catch (_error) {
      break;
    }
  }

  return current;
}

const CLEAN_PHRASE_PAIRS = PHRASE_PAIRS.map(([en, hi]) => [en, repairMojibake(hi)]);
const CLEAN_WORD_PAIRS = WORD_PAIRS.map(([en, hi]) => [en, repairMojibake(hi)]);

const FORWARD_PHRASES = [...CLEAN_PHRASE_PAIRS].sort((a, b) => b[0].length - a[0].length);
const REVERSE_PHRASES = [...CLEAN_PHRASE_PAIRS].map(([en, hi]) => [hi, en]).sort((a, b) => b[0].length - a[0].length);
const FORWARD_WORDS = [...CLEAN_WORD_PAIRS].sort((a, b) => b[0].length - a[0].length);
const REVERSE_WORDS = [...CLEAN_WORD_PAIRS].map(([en, hi]) => [hi, en]).sort((a, b) => b[0].length - a[0].length);

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function replacePairs(text, pairs) {
  let output = text;
  pairs.forEach(([from, to]) => {
    if (!from || from === to) return;
    const regex = new RegExp(escapeRegExp(from), 'gi');
    output = output.replace(regex, to);
  });
  return output;
}

function replaceWordPairs(text, pairs) {
  let output = text;
  pairs.forEach(([from, to]) => {
    if (!from || from === to) return;
    const regex = new RegExp(`\\b${escapeRegExp(from)}\\b`, 'gi');
    output = output.replace(regex, to);
  });
  return output;
}

function translateText(input, language) {
  if (typeof input !== 'string' || !input.trim()) return input;

  if (language === 'hi') {
    const phrasePass = replacePairs(input, FORWARD_PHRASES);
    return replaceWordPairs(phrasePass, FORWARD_WORDS);
  }

  const phrasePass = replacePairs(input, REVERSE_PHRASES);
  return replaceWordPairs(phrasePass, REVERSE_WORDS);
}

function shouldSkipNode(textNode) {
  const parent = textNode?.parentElement;
  if (!parent) return true;
  if (parent.closest('[data-no-translate="true"]')) return true;
  const tag = parent.tagName;
  return tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT' || tag === 'CODE' || tag === 'PRE';
}

function translateDom(root, language) {
  if (!root) return;

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  const textNodes = [];
  let node = walker.nextNode();
  while (node) {
    textNodes.push(node);
    node = walker.nextNode();
  }

  textNodes.forEach((textNode) => {
    if (shouldSkipNode(textNode)) return;
    const nextValue = translateText(textNode.nodeValue, language);
    if (nextValue !== textNode.nodeValue) {
      textNode.nodeValue = nextValue;
    }
  });

  const attrSelectors = ['input[placeholder]', 'textarea[placeholder]', '[title]', '[aria-label]'];
  root.querySelectorAll(attrSelectors.join(',')).forEach((el) => {
    if (el.closest('[data-no-translate="true"]')) return;
    ['placeholder', 'title', 'aria-label'].forEach((attr) => {
      if (!el.hasAttribute(attr)) return;
      const value = el.getAttribute(attr);
      const translated = translateText(value, language);
      if (translated !== value) el.setAttribute(attr, translated);
    });
  });
}

export function LanguageProvider({ children }) {
  const [language, setLanguage] = useState(() => localStorage.getItem(STORAGE_KEY) || 'en');

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY, language);
    document.documentElement.setAttribute('lang', language === 'hi' ? 'hi' : 'en');

    const run = () => translateDom(document.body, language);
    run();

    const observer = new MutationObserver((mutations) => {
      mutations.forEach((mutation) => {
        mutation.addedNodes.forEach((addedNode) => {
          if (addedNode.nodeType === Node.ELEMENT_NODE) {
            translateDom(addedNode, language);
          }
          if (addedNode.nodeType === Node.TEXT_NODE && !shouldSkipNode(addedNode)) {
            const translated = translateText(addedNode.nodeValue, language);
            if (translated !== addedNode.nodeValue) {
              addedNode.nodeValue = translated;
            }
          }
        });
      });
    });

    observer.observe(document.body, { childList: true, subtree: true });
    return () => observer.disconnect();
  }, [language]);

  const value = useMemo(() => ({ language, setLanguage }), [language]);
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>;
}

export function useLanguage() {
  return useContext(LanguageContext);
}
