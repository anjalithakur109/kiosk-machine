-- Database Schema for Fintech Cloud Application

CREATE DATABASE IF NOT EXISTS fintech_cloud;
USE fintech_cloud;

-- 1. Kiosks Table
-- Stores information about each physical kiosk machine
CREATE TABLE IF NOT EXISTS kiosks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    kiosk_uuid VARCHAR(50) UNIQUE NOT NULL,
    location_name VARCHAR(100),
    branch_code VARCHAR(20),
    is_active BOOLEAN DEFAULT TRUE,
    installed_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    city VARCHAR(100),
    state VARCHAR(100),
    landmark VARCHAR(255),
    coordinates VARCHAR(100),
    last_seen_at DATETIME NULL,
    last_heartbeat_at DATETIME NULL,
    last_heartbeat_ip VARCHAR(64) NULL,
    device_version VARCHAR(50) NULL
);

CREATE TABLE IF NOT EXISTS kiosk_heartbeats (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    kiosk_id INT NOT NULL,
    heartbeat_at TIMESTAMP NULL DEFAULT CURRENT_TIMESTAMP,
    ip_address VARCHAR(64) NULL,
    app_version VARCHAR(50) NULL,
    device_status VARCHAR(50) NULL,
    payload JSON NULL,
    INDEX idx_kiosk_heartbeat_kiosk_time (kiosk_id, heartbeat_at),
    INDEX idx_kiosk_heartbeat_time (heartbeat_at),
    CONSTRAINT fk_kiosk_heartbeats_kiosk
        FOREIGN KEY (kiosk_id) REFERENCES kiosks(id) ON DELETE CASCADE
);

-- 1b. Admins Table
-- Stores administrative users for kiosk setup and dashboard management
CREATE TABLE IF NOT EXISTS admins (
    id INT AUTO_INCREMENT PRIMARY KEY,
    username VARCHAR(50) UNIQUE NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    mobile_number VARCHAR(15) UNIQUE NOT NULL,
    role ENUM('SUPER_ADMIN', 'SUPPORT_ADMIN', 'VIEW_ONLY') DEFAULT 'VIEW_ONLY',
    permissions JSON NULL,
    is_active BOOLEAN DEFAULT TRUE,
    expires_at DATETIME NULL,
    session_version INT NOT NULL DEFAULT 1,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Admin Audit Logs (rich context for security and governance)
CREATE TABLE IF NOT EXISTS admin_audit_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    performed_by VARCHAR(100) NOT NULL,
    target_admin VARCHAR(100) NULL,
    action VARCHAR(100) NOT NULL,
    details JSON NULL,
    ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(512) NULL,
    before_state JSON NULL,
    after_state JSON NULL,
    state_diff JSON NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_admin_audit_created_at (created_at),
    INDEX idx_admin_audit_action (action)
);

-- Workflow approval requests for sensitive admin actions
CREATE TABLE IF NOT EXISTS admin_approval_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    action VARCHAR(64) NOT NULL,
    target_admin_id INT NULL,
    requested_by VARCHAR(100) NOT NULL,
    second_approver VARCHAR(100) NOT NULL,
    otp_code VARCHAR(12) NOT NULL,
    status ENUM('PENDING','APPROVED','EXPIRED','USED') DEFAULT 'PENDING',
    expires_at TIMESTAMP NOT NULL,
    approved_at TIMESTAMP NULL,
    used_at TIMESTAMP NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_admin_approval_lookup (action, target_admin_id, second_approver, status, expires_at)
);

-- 2. Users Table
-- Stores basic user information collected during Signup/Login
CREATE TABLE IF NOT EXISTS users (
    id INT AUTO_INCREMENT PRIMARY KEY,
    full_name VARCHAR(100) NOT NULL,
    mobile_number VARCHAR(15) UNIQUE NOT NULL,
    pan_number VARCHAR(10),
    email VARCHAR(100) UNIQUE,
    registered_at_kiosk_id INT, -- Track where the user registered
    registration_location VARCHAR(255),
    profile_pic_url VARCHAR(255),
    is_blocked BOOLEAN DEFAULT FALSE,
    risk_level ENUM('LOW','MEDIUM','HIGH') DEFAULT 'LOW',
    admin_note TEXT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (registered_at_kiosk_id) REFERENCES kiosks(id) ON DELETE SET NULL
);

-- PAN blacklist records
-- Stores PANs that must be denied before login/eligibility/loan creation
CREATE TABLE IF NOT EXISTS pan_blacklist_records (
    id INT AUTO_INCREMENT PRIMARY KEY,
    pan VARCHAR(10) NOT NULL UNIQUE,
    reason TEXT NOT NULL,
    is_blacklisted BOOLEAN NOT NULL DEFAULT TRUE,
    created_by VARCHAR(100) NOT NULL DEFAULT 'System',
    updated_by VARCHAR(100) NOT NULL DEFAULT 'System',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_pan_blacklist_is_blacklisted (is_blacklisted),
    INDEX idx_pan_blacklist_pan (pan)
);

-- 3. Eligibility Checks Table (Remains same, linked to user)
CREATE TABLE IF NOT EXISTS eligibility_checks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT,
    aadhaar_number VARCHAR(20) NOT NULL,
    pan_number VARCHAR(10) NOT NULL,
    cibil_score INT,
    is_eligible BOOLEAN DEFAULT FALSE,
    checked_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

-- 4. Loan Applications Table
-- Stores details of the loan application and the selected offer
CREATE TABLE IF NOT EXISTS loan_applications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NOT NULL,
    initiated_at_kiosk_id INT, -- CRITICAL: Track which kiosk initiated the loan
    loan_amount DECIMAL(15, 2) NOT NULL,
    interest_rate DECIMAL(5, 2) NOT NULL,
    tenure_months INT NOT NULL,
    bank_name VARCHAR(100) NOT NULL,
    application_status ENUM('PENDING', 'APPROVED', 'REJECTED', 'DISBURSED') DEFAULT 'PENDING',
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    FOREIGN KEY (initiated_at_kiosk_id) REFERENCES kiosks(id) ON DELETE SET NULL
);

-- 4. Documents Table
-- Stores references to uploaded documents (Salary Slips, Photos)
CREATE TABLE IF NOT EXISTS documents (
    id INT AUTO_INCREMENT PRIMARY KEY,
    application_id INT NOT NULL,
    document_type ENUM('SALARY_SLIP', 'LIVE_PHOTO', 'AADHAAR_FRONT', 'AADHAAR_BACK', 'PAN_CARD', 'OTHER') NOT NULL,
    file_path VARCHAR(255) NOT NULL, -- Path to the file storage (e.g., S3 or local uploads)
    uploaded_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (application_id) REFERENCES loan_applications(id) ON DELETE CASCADE
);

-- PAN Details Verification Storage
CREATE TABLE IF NOT EXISTS pan_details (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    mobile_number VARCHAR(15) NOT NULL,
    pan VARCHAR(10) NOT NULL,
    pan_type VARCHAR(50),
    fullname VARCHAR(255),
    first_name VARCHAR(100),
    middle_name VARCHAR(100),
    last_name VARCHAR(100),
    gender VARCHAR(20),
    aadhaar_number VARCHAR(50),
    aadhaar_linked BOOLEAN,
    dob VARCHAR(50),
    mobile VARCHAR(30),
    email VARCHAR(255),
    address_json JSON,
    api_result_code INT,
    request_id VARCHAR(100),
    client_ref_num VARCHAR(100),
    response_payload JSON,
    verified_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
    INDEX idx_pan_details_mobile (mobile_number),
    INDEX idx_pan_details_pan (pan)
);

-- Phone-to-Credit lookup storage
CREATE TABLE IF NOT EXISTS phone_to_credit_lookup_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    mobile_number VARCHAR(20) NOT NULL,
    phone_number VARCHAR(20) NULL,
    requester_name VARCHAR(255) NULL,
    ndd_search_type VARCHAR(32) NULL,
    pan_number VARCHAR(20) NULL,
    status VARCHAR(32) NOT NULL DEFAULT 'SUCCESS',
    request_payload JSON NULL,
    response_payload JSON NULL,
    normalized_payload JSON NULL,
    error_message TEXT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_phone_to_credit_mobile (mobile_number),
    INDEX idx_phone_to_credit_user (user_id),
    INDEX idx_phone_to_credit_pan (pan_number),
    INDEX idx_phone_to_credit_status (status)
);

-- Credit bureau pulls and full raw bureau responses
CREATE TABLE IF NOT EXISTS credit_bureau_checks (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    mobile_number VARCHAR(15) NULL,
    pan_number VARCHAR(10) NOT NULL,
    provider_name VARCHAR(64) NOT NULL DEFAULT 'CRIF_HIGH_MARK',
    inquiry_ref_no VARCHAR(64) NULL,
    provider_reference_id VARCHAR(128) NULL,
    bureau_status VARCHAR(64) NULL,
    credit_score INT NULL,
    applicant_name VARCHAR(255) NULL,
    report_generated_at DATETIME NULL,
    request_payload JSON NULL,
    parsed_summary JSON NULL,
    response_payload LONGTEXT NULL,
    report_html LONGTEXT NULL,
    decoded_report_type VARCHAR(32) NULL,
    decoded_report_content LONGBLOB NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
    INDEX idx_credit_bureau_user (user_id),
    INDEX idx_credit_bureau_mobile (mobile_number),
    INDEX idx_credit_bureau_pan (pan_number),
    INDEX idx_credit_bureau_created (created_at)
);

-- 5. OTPs Table (Persistent storage for OTPs)
CREATE TABLE IF NOT EXISTS otps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    mobile_number VARCHAR(15) NOT NULL,
    otp_code VARCHAR(10) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP + INTERVAL 10 MINUTE),
    is_used BOOLEAN DEFAULT FALSE,
    usage_count INT NOT NULL DEFAULT 0,
    INDEX idx_mobile_otp (mobile_number, otp_code)
);

-- 6. Email OTPs Table (for email verification flow)
CREATE TABLE IF NOT EXISTS email_otps (
    id INT AUTO_INCREMENT PRIMARY KEY,
    email VARCHAR(255) NOT NULL,
    otp_code VARCHAR(10) NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    expires_at TIMESTAMP DEFAULT (CURRENT_TIMESTAMP + INTERVAL 10 MINUTE),
    is_used BOOLEAN DEFAULT FALSE,
    INDEX idx_email_otp (email, otp_code)
);

CREATE TABLE IF NOT EXISTS trouble_login_requests (
    id INT AUTO_INCREMENT PRIMARY KEY,
    contact_number VARCHAR(15) NOT NULL,
    email VARCHAR(255) NOT NULL,
    pan_number VARCHAR(10) NOT NULL,
    issue_description TEXT NOT NULL,
    kiosk_id VARCHAR(64) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_trouble_login_contact (contact_number),
    INDEX idx_trouble_login_pan (pan_number),
    INDEX idx_trouble_login_created (created_at)
);

-- 7. Loan Journeys Table (client loan progress + sanction letter)
CREATE TABLE IF NOT EXISTS loan_journeys (
    id INT AUTO_INCREMENT PRIMARY KEY,
    loan_id VARCHAR(32) NOT NULL UNIQUE,
    user_id INT NULL,
    mobile_number VARCHAR(15) NULL,
    email VARCHAR(255) NULL,
    customer_name VARCHAR(255) NULL,
    customer_address TEXT NULL,
    date_of_birth VARCHAR(50) NULL,
    pan_number VARCHAR(10) NULL,
    aadhaar_request_id VARCHAR(100) NULL,
    aadhaar_last4 VARCHAR(4) NULL,
    stage ENUM('EMAIL_AADHAAR_VERIFIED','SUMMARY_CONFIRMED','DISBURSEMENT_READY','DISBURSED') DEFAULT 'EMAIL_AADHAAR_VERIFIED',
    sanctioned_amount DECIMAL(15, 2) NOT NULL,
    processing_fee DECIMAL(15, 2) NOT NULL,
    gst_amount DECIMAL(15, 2) NOT NULL,
    final_disbursement DECIMAL(15, 2) NOT NULL,
    tenure_days INT NOT NULL,
    total_interest_charge DECIMAL(15, 2) NOT NULL DEFAULT 0,
    total_repayment_amount DECIMAL(15, 2) NOT NULL DEFAULT 0,
    repayment_date VARCHAR(32) NULL,
    bank_name VARCHAR(100) NULL,
    account_last4 VARCHAR(4) NULL,
    ifsc_code VARCHAR(11) NULL,
    sanction_letter_html LONGTEXT NULL,
    sanction_letter_sent_at DATETIME NULL,
    borrower_signature_data LONGTEXT NULL,
    borrower_signature_signed_at DATETIME NULL,
    borrower_signature_ip_address VARCHAR(64) NULL,
    borrower_signature_user_agent VARCHAR(512) NULL,
    reference1_name VARCHAR(255) NULL,
    reference1_number VARCHAR(15) NULL,
    reference1_relation VARCHAR(50) NULL,
    reference2_name VARCHAR(255) NULL,
    reference2_number VARCHAR(15) NULL,
    reference2_relation VARCHAR(50) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
    INDEX idx_loan_journeys_user_id (user_id),
    INDEX idx_loan_journeys_mobile (mobile_number),
    INDEX idx_loan_journeys_email (email),
    INDEX idx_loan_journeys_stage (stage)
);

-- 7c. Sanction Letter Documents Table
CREATE TABLE IF NOT EXISTS sanction_letter_documents (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    loan_id VARCHAR(32) NOT NULL UNIQUE,
    user_id INT NULL,
    document_status ENUM('GENERATED','AVAILABLE','SENT') NOT NULL DEFAULT 'GENERATED',
    sanction_letter_html LONGTEXT NULL,
    pdf_relative_path VARCHAR(512) NULL,
    pdf_sha256 VARCHAR(64) NULL,
    pdf_size_bytes INT NULL,
    generated_source VARCHAR(32) NOT NULL DEFAULT 'PDF_GENERATION',
    generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
    INDEX idx_sanction_letter_documents_user_id (user_id),
    INDEX idx_sanction_letter_documents_status (document_status)
);

-- 7d. Sanction Letter Links Table
-- Stores generated browser-openable URLs for each loan.
CREATE TABLE IF NOT EXISTS sanction_letter_links (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    loan_id VARCHAR(32) NOT NULL UNIQUE,
    user_id INT NULL,
    view_url TEXT NOT NULL,
    download_url TEXT NOT NULL,
    token_expires_at DATETIME NOT NULL,
    generated_source VARCHAR(32) NOT NULL DEFAULT 'JOURNEY_HTML',
    generated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL,
    INDEX idx_sanction_letter_links_user_id (user_id),
    INDEX idx_sanction_letter_links_token_expires_at (token_expires_at)
);

-- 7b. PayU Webhook Events Table
-- Stores redacted PayU callback payloads and settlement metadata
CREATE TABLE IF NOT EXISTS payu_webhook_events (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    loan_id VARCHAR(32) NULL,
    user_id BIGINT NULL,
    mobile_number VARCHAR(64) NULL COMMENT 'Hashed lookup token, never raw mobile number',
    email VARCHAR(64) NULL COMMENT 'Hashed lookup token, never raw email',
    mobile_number_hmac VARCHAR(64) NULL COMMENT 'HMAC lookup token for mobile number',
    email_hmac VARCHAR(64) NULL COMMENT 'HMAC lookup token for email',
    txnid VARCHAR(64) NOT NULL DEFAULT '',
    mihpayid VARCHAR(128) NOT NULL DEFAULT '',
    provider_name VARCHAR(32) NOT NULL DEFAULT 'PAYU',
    event_type VARCHAR(120) NOT NULL DEFAULT '',
    payment_status VARCHAR(32) NULL,
    amount DECIMAL(15, 2) NULL,
    hash_valid BOOLEAN NOT NULL DEFAULT FALSE,
    verified BOOLEAN NOT NULL DEFAULT FALSE,
    settlement_status VARCHAR(80) NULL,
    signature VARCHAR(255) NULL,
    request_payload JSON NULL,
    response_payload JSON NULL,
    headers_json JSON NULL,
    ip_address VARCHAR(100) NULL,
    user_agent VARCHAR(500) NULL,
    created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_payu_webhook_loan (loan_id),
    INDEX idx_payu_webhook_user (user_id),
    INDEX idx_payu_webhook_mobile_hmac (mobile_number_hmac),
    INDEX idx_payu_webhook_email_hmac (email_hmac),
    INDEX idx_payu_webhook_txn_ref (txnid),
    INDEX idx_payu_webhook_mihpayid (mihpayid),
    INDEX idx_payu_webhook_status (payment_status),
    INDEX idx_payu_webhook_event_type (event_type),
    INDEX idx_payu_webhook_created_at (created_at),
    UNIQUE KEY ux_payu_webhook_delivery (txnid, mihpayid, event_type),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL ON UPDATE CASCADE,
    FOREIGN KEY (loan_id) REFERENCES loan_journeys(loan_id) ON DELETE SET NULL ON UPDATE CASCADE
);

-- 7a. Digilocker e-Aadhaar verification cache
CREATE TABLE IF NOT EXISTS loan_application_progress (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    mobile_number VARCHAR(15) NOT NULL,
    pan_number VARCHAR(10) NULL,
    current_step INT NOT NULL DEFAULT 1,
    journey_state_json LONGTEXT NULL,
    status ENUM('ACTIVE','COMPLETED','CLEARED') NOT NULL DEFAULT 'ACTIVE',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_loan_application_progress_mobile (mobile_number),
    INDEX idx_loan_application_progress_user_id (user_id),
    INDEX idx_loan_application_progress_pan (pan_number),
    FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 7b. Digilocker e-Aadhaar verification cache
CREATE TABLE IF NOT EXISTS e_aadhaar_verifications (
    id INT AUTO_INCREMENT PRIMARY KEY,
    request_id VARCHAR(100) NOT NULL UNIQUE,
    user_id INT NULL,
    mobile_number VARCHAR(15) NULL,
    email VARCHAR(255) NULL,
    name VARCHAR(255) NULL,
    masked_uid VARCHAR(20) NULL,
    aadhaar_last4 VARCHAR(4) NULL,
    dob VARCHAR(20) NULL,
    gender VARCHAR(20) NULL,
    address TEXT NULL,
    district VARCHAR(120) NULL,
    city VARCHAR(120) NULL,
    state VARCHAR(120) NULL,
    pincode VARCHAR(12) NULL,
    country VARCHAR(120) NULL,
    photo_url TEXT NULL,
    aadhaar_pdf_url TEXT NULL,
    aadhaar_jpeg_url TEXT NULL,
    x509_subject_name VARCHAR(255) NULL,
    valid_aadhaar_dsc VARCHAR(10) NULL,
    response_payload JSON NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_e_aadhaar_mobile (mobile_number),
    INDEX idx_e_aadhaar_email (email)
);

-- 7b. BRE rule settings (database-backed offer engine config editable by admin)
CREATE TABLE IF NOT EXISTS bre_rule_settings (
    setting_key VARCHAR(100) PRIMARY KEY,
    setting_value VARCHAR(255) NOT NULL,
    value_type ENUM('number','string','boolean') NOT NULL DEFAULT 'number',
    description VARCHAR(500) NULL,
    updated_by VARCHAR(100) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 8. Bank verification logs (request/response tracking for account + IFSC checks)
CREATE TABLE IF NOT EXISTS bank_verification_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    mobile_number VARCHAR(15) NULL,
    beneficiary_name VARCHAR(255) NULL,
    account_last4 VARCHAR(4) NULL,
    ifsc_code VARCHAR(11) NULL,
    request_payload JSON NULL,
    response_payload JSON NULL,
    verification_status VARCHAR(32) NULL,
    reason VARCHAR(255) NULL,
    provider_reference_id VARCHAR(128) NULL,
    ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(512) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_bank_verification_mobile (mobile_number),
    INDEX idx_bank_verification_status (verification_status),
    INDEX idx_bank_verification_created_at (created_at)
);

-- 9. Penny drop logs (store every penny drop attempt user-wise)
CREATE TABLE IF NOT EXISTS penny_drop_logs (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    mobile_number VARCHAR(15) NULL,
    pan_number VARCHAR(10) NULL,
    account_number VARCHAR(40) NULL,
    ifsc_code VARCHAR(11) NULL,
    beneficiary_name VARCHAR(255) NULL,
    email VARCHAR(255) NULL,
    user_validation_status VARCHAR(32) NULL,
    penny_drop_status VARCHAR(32) NULL,
    failure_stage VARCHAR(64) NULL,
    reason VARCHAR(255) NULL,
    provider_reference_id VARCHAR(128) NULL,
    provider_active VARCHAR(16) NULL,
    provider_reason VARCHAR(255) NULL,
    provider_name_match VARCHAR(32) NULL,
    provider_mobile_match VARCHAR(32) NULL,
    provider_name_match_score DECIMAL(5,4) NULL,
    provider_bank_response VARCHAR(255) NULL,
    provider_bank_rrn VARCHAR(128) NULL,
    provider_bene_name VARCHAR(255) NULL,
    provider_bene_mobile VARCHAR(20) NULL,
    provider_bene_ifsc VARCHAR(11) NULL,
    provider_ifsc_status VARCHAR(32) NULL,
    provider_ifsc_bank_name VARCHAR(255) NULL,
    provider_audit_nature VARCHAR(64) NULL,
    provider_audit_value VARCHAR(128) NULL,
    provider_audit_timestamp VARCHAR(64) NULL,
    request_payload JSON NULL,
    response_payload JSON NULL,
    ip_address VARCHAR(64) NULL,
    user_agent VARCHAR(512) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    INDEX idx_penny_drop_user_id (user_id),
    INDEX idx_penny_drop_mobile (mobile_number),
    INDEX idx_penny_drop_pan (pan_number),
    INDEX idx_penny_drop_status (penny_drop_status),
    INDEX idx_penny_drop_created_at (created_at)
);

-- 10. MoneyOne session state (current AA consent/FI status for kiosk resume flows)
CREATE TABLE IF NOT EXISTS moneyone_sessions (
    id INT AUTO_INCREMENT PRIMARY KEY,
    loan_id VARCHAR(32) NULL,
    user_id INT NULL,
    mobile_number VARCHAR(15) NULL,
    email VARCHAR(255) NULL,
    consent_handle VARCHAR(120) NULL,
    consent_id VARCHAR(120) NULL,
    session_id VARCHAR(120) NULL,
    fi_request_id VARCHAR(120) NULL,
    vua VARCHAR(120) NULL,
    account_id VARCHAR(120) NULL,
    product_id VARCHAR(120) NULL,
    fetch_type VARCHAR(40) NULL,
    status VARCHAR(80) NULL,
    last_event_type VARCHAR(80) NULL,
    last_event_status VARCHAR(120) NULL,
    redirect_url TEXT NULL,
    source VARCHAR(32) NULL,
    request_payload JSON NULL,
    response_payload JSON NULL,
    analysis_payload JSON NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    INDEX idx_moneyone_sessions_loan (loan_id),
    INDEX idx_moneyone_sessions_user (user_id),
    INDEX idx_moneyone_sessions_mobile (mobile_number),
    INDEX idx_moneyone_sessions_consent_handle (consent_handle),
    INDEX idx_moneyone_sessions_consent_id (consent_id),
    INDEX idx_moneyone_sessions_session_id (session_id),
    INDEX idx_moneyone_sessions_fi_request_id (fi_request_id)
);

-- 11. User reference hints table
CREATE TABLE IF NOT EXISTS user_reference_hints (
    id INT AUTO_INCREMENT PRIMARY KEY,
    user_id INT NULL,
    mobile_number VARCHAR(15) NOT NULL,
    ref1_name VARCHAR(255) NULL,
    ref1_mobile VARCHAR(15) NULL,
    ref1_relation VARCHAR(50) NULL,
    ref2_name VARCHAR(255) NULL,
    ref2_mobile VARCHAR(15) NULL,
    ref2_relation VARCHAR(50) NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
    UNIQUE KEY uniq_user_ref_hints_mobile (mobile_number)
);

-- Indexes for performance
CREATE INDEX idx_mobile ON users(mobile_number);
CREATE INDEX idx_user_applications ON loan_applications(user_id);
