CREATE DATABASE IF NOT EXISTS `kiosk_prod`
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE `kiosk_prod`;

CREATE TABLE IF NOT EXISTS kiosks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  kiosk_code VARCHAR(64) NOT NULL UNIQUE,
  kiosk_name VARCHAR(255) NULL,
  city VARCHAR(120) NULL,
  state VARCHAR(120) NULL,
  status ENUM('ACTIVE', 'INACTIVE', 'MAINTENANCE') NOT NULL DEFAULT 'ACTIVE',
  metadata_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_kiosks_status (status),
  INDEX idx_kiosks_city_state (city, state)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS clients (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  external_user_id BIGINT NULL,
  kiosk_id BIGINT NULL,
  client_ref VARCHAR(64) NOT NULL UNIQUE,
  full_name VARCHAR(255) NULL,
  mobile_number VARCHAR(15) NOT NULL,
  pan_number VARCHAR(10) NULL,
  email VARCHAR(255) NULL,
  date_of_birth DATE NULL,
  current_city VARCHAR(120) NULL,
  current_state VARCHAR(120) NULL,
  registration_source ENUM('KIOSK', 'WEB', 'ADMIN', 'IMPORT') NOT NULL DEFAULT 'KIOSK',
  lifecycle_status ENUM('LEAD', 'IN_PROGRESS', 'APPROVED', 'DISBURSED', 'ACTIVE', 'CLOSED', 'REJECTED', 'BLOCKED') NOT NULL DEFAULT 'LEAD',
  risk_level ENUM('LOW', 'MEDIUM', 'HIGH') NOT NULL DEFAULT 'LOW',
  is_blocked BOOLEAN NOT NULL DEFAULT FALSE,
  latest_journey_id BIGINT NULL,
  metadata_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_clients_mobile (mobile_number),
  UNIQUE KEY uniq_clients_pan (pan_number),
  UNIQUE KEY uniq_clients_email (email),
  INDEX idx_clients_kiosk (kiosk_id),
  INDEX idx_clients_status (lifecycle_status),
  INDEX idx_clients_risk (risk_level),
  CONSTRAINT fk_clients_kiosk FOREIGN KEY (kiosk_id) REFERENCES kiosks(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS auth_otps (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  client_id BIGINT NULL,
  mobile_number VARCHAR(15) NULL,
  email VARCHAR(255) NULL,
  otp_channel ENUM('SMS', 'EMAIL') NOT NULL,
  purpose VARCHAR(64) NOT NULL,
  otp_code_hash VARCHAR(255) NULL,
  request_status ENUM('TRIGGERED', 'SENT', 'FAILED', 'VERIFIED', 'EXPIRED', 'REJECTED') NOT NULL DEFAULT 'TRIGGERED',
  provider_name VARCHAR(64) NULL,
  provider_reference_id VARCHAR(128) NULL,
  expires_at DATETIME NULL,
  verified_at DATETIME NULL,
  failure_reason VARCHAR(255) NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(512) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_auth_otps_client (client_id),
  INDEX idx_auth_otps_mobile (mobile_number),
  INDEX idx_auth_otps_email (email),
  INDEX idx_auth_otps_status (request_status),
  INDEX idx_auth_otps_created (created_at),
  CONSTRAINT fk_auth_otps_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS login_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  client_id BIGINT NULL,
  kiosk_id BIGINT NULL,
  mobile_number VARCHAR(15) NULL,
  login_method ENUM('OTP', 'ADMIN', 'TOKEN_REFRESH') NOT NULL DEFAULT 'OTP',
  login_status ENUM('SUCCESS', 'FAILED', 'LOCKED', 'REJECTED') NOT NULL,
  linked_otp_id BIGINT NULL,
  failure_reason VARCHAR(255) NULL,
  ip_address VARCHAR(64) NULL,
  user_agent VARCHAR(512) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_login_events_client (client_id),
  INDEX idx_login_events_kiosk (kiosk_id),
  INDEX idx_login_events_status (login_status),
  INDEX idx_login_events_created (created_at),
  CONSTRAINT fk_login_events_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE SET NULL,
  CONSTRAINT fk_login_events_kiosk FOREIGN KEY (kiosk_id) REFERENCES kiosks(id) ON DELETE SET NULL,
  CONSTRAINT fk_login_events_otp FOREIGN KEY (linked_otp_id) REFERENCES auth_otps(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journey_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  client_id BIGINT NOT NULL,
  kiosk_id BIGINT NULL,
  journey_ref VARCHAR(64) NOT NULL UNIQUE,
  source_channel ENUM('KIOSK', 'WEB', 'MOBILE', 'SUPPORT', 'ADMIN') NOT NULL DEFAULT 'KIOSK',
  current_step_code VARCHAR(64) NULL,
  current_step_number INT NOT NULL DEFAULT 1,
  status ENUM('ACTIVE', 'COMPLETED', 'ABANDONED', 'REJECTED', 'DISBURSED', 'CLOSED') NOT NULL DEFAULT 'ACTIVE',
  lead_type ENUM('FRESH', 'REPEAT', 'RETURNING', 'SUPPORT_RETRY') NOT NULL DEFAULT 'FRESH',
  started_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_activity_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  completed_at DATETIME NULL,
  abandoned_at DATETIME NULL,
  rejection_reason VARCHAR(255) NULL,
  last_error_code VARCHAR(64) NULL,
  last_error_message VARCHAR(255) NULL,
  snapshot_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_journey_sessions_client (client_id),
  INDEX idx_journey_sessions_kiosk (kiosk_id),
  INDEX idx_journey_sessions_status (status),
  INDEX idx_journey_sessions_step (current_step_code, current_step_number),
  INDEX idx_journey_sessions_activity (last_activity_at),
  CONSTRAINT fk_journey_sessions_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_journey_sessions_kiosk FOREIGN KEY (kiosk_id) REFERENCES kiosks(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS journey_step_events (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  step_code VARCHAR(64) NOT NULL,
  step_number INT NOT NULL DEFAULT 1,
  event_type ENUM('ENTERED', 'SUBMITTED', 'VERIFIED', 'FAILED', 'SKIPPED', 'SAVED', 'RESUMED') NOT NULL,
  event_status ENUM('SUCCESS', 'FAILED', 'PENDING') NOT NULL DEFAULT 'SUCCESS',
  actor_type ENUM('CLIENT', 'SYSTEM', 'AGENT', 'ADMIN') NOT NULL DEFAULT 'CLIENT',
  error_code VARCHAR(64) NULL,
  event_message VARCHAR(255) NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_journey_step_events_journey (journey_id),
  INDEX idx_journey_step_events_client (client_id),
  INDEX idx_journey_step_events_step (step_code, step_number),
  INDEX idx_journey_step_events_status (event_status),
  INDEX idx_journey_step_events_created (created_at),
  CONSTRAINT fk_journey_step_events_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_journey_step_events_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS digilocker_requests (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  request_id VARCHAR(100) NOT NULL UNIQUE,
  status ENUM('CREATED', 'PENDING', 'AUTHORIZED', 'FETCHED', 'FAILED') NOT NULL DEFAULT 'CREATED',
  masked_uid VARCHAR(20) NULL,
  aadhaar_last4 VARCHAR(4) NULL,
  name VARCHAR(255) NULL,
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
  valid_aadhaar_dsc VARCHAR(10) NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_digilocker_journey (journey_id),
  INDEX idx_digilocker_client (client_id),
  INDEX idx_digilocker_status (status),
  CONSTRAINT fk_digilocker_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_digilocker_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS phone_to_credit_lookup_logs (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT NULL,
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
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_phone_to_credit_mobile (mobile_number),
  INDEX idx_phone_to_credit_user (user_id),
  INDEX idx_phone_to_credit_pan (pan_number),
  INDEX idx_phone_to_credit_status (status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS face_match_attempts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  digilocker_request_id BIGINT NULL,
  provider_name VARCHAR(64) NOT NULL DEFAULT 'aws-rekognition',
  match_status ENUM('MATCHED', 'MISMATCH', 'AADHAAR_NOT_FOUND', 'AADHAAR_IMAGE_MISSING', 'FAILED') NOT NULL,
  similarity_score DECIMAL(5,2) NULL,
  threshold_score DECIMAL(5,2) NULL,
  reason VARCHAR(255) NULL,
  selfie_image_url TEXT NULL,
  aadhaar_image_url TEXT NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_face_match_journey (journey_id),
  INDEX idx_face_match_client (client_id),
  INDEX idx_face_match_status (match_status),
  CONSTRAINT fk_face_match_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_face_match_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_face_match_digilocker FOREIGN KEY (digilocker_request_id) REFERENCES digilocker_requests(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bank_verification_attempts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  verification_stage ENUM('ACCOUNT_VERIFICATION', 'PENNY_DROP') NOT NULL DEFAULT 'ACCOUNT_VERIFICATION',
  verification_status ENUM('VERIFIED', 'REJECTED', 'FAILED', 'PENDING') NOT NULL,
  beneficiary_name VARCHAR(255) NULL,
  account_last4 VARCHAR(4) NULL,
  ifsc_code VARCHAR(11) NULL,
  provider_name VARCHAR(64) NULL,
  provider_reference_id VARCHAR(128) NULL,
  reason VARCHAR(255) NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bank_verification_journey (journey_id),
  INDEX idx_bank_verification_client (client_id),
  INDEX idx_bank_verification_status (verification_status),
  CONSTRAINT fk_bank_verification_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_bank_verification_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS bureau_checks (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NULL,
  client_id BIGINT NOT NULL,
  provider_name VARCHAR(64) NOT NULL DEFAULT 'CRIF_HIGH_MARK',
  bureau_status VARCHAR(64) NULL,
  inquiry_ref_no VARCHAR(64) NULL,
  provider_reference_id VARCHAR(128) NULL,
  credit_score INT NULL,
  score_band VARCHAR(32) NULL,
  applicant_name VARCHAR(255) NULL,
  report_generated_at DATETIME NULL,
  request_payload JSON NULL,
  parsed_summary JSON NULL,
  response_payload LONGTEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_bureau_checks_client (client_id),
  INDEX idx_bureau_checks_journey (journey_id),
  INDEX idx_bureau_checks_score (credit_score),
  INDEX idx_bureau_checks_created (created_at),
  CONSTRAINT fk_bureau_checks_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_bureau_checks_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS aa_sessions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  provider_name VARCHAR(64) NOT NULL DEFAULT 'ACCOUNT_AGGREGATOR',
  consent_handle VARCHAR(128) NULL,
  consent_id VARCHAR(128) NULL,
  session_id VARCHAR(128) NULL,
  customer_id VARCHAR(128) NULL,
  aa_status VARCHAR(64) NULL,
  salary_detected BOOLEAN NOT NULL DEFAULT FALSE,
  salary_amount DECIMAL(15,2) NULL,
  bounce_count_1m INT NOT NULL DEFAULT 0,
  bounce_count_3m INT NOT NULL DEFAULT 0,
  linked_accounts_json JSON NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_aa_sessions_journey (journey_id),
  INDEX idx_aa_sessions_client (client_id),
  INDEX idx_aa_sessions_status (aa_status),
  CONSTRAINT fk_aa_sessions_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_aa_sessions_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS offer_decisions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  journey_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  bureau_check_id BIGINT NULL,
  aa_session_id BIGINT NULL,
  engine_version VARCHAR(64) NOT NULL,
  decision_status ENUM('APPROVED', 'DECLINED', 'INSUFFICIENT_DATA', 'MANUAL_REVIEW') NOT NULL,
  rule_code VARCHAR(64) NULL,
  reason TEXT NULL,
  segment_code VARCHAR(64) NULL,
  offered_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  tenure_days INT NULL,
  interest_rate_daily DECIMAL(8,5) NULL,
  processing_fee_percent DECIMAL(8,4) NULL,
  underwriting_snapshot_json JSON NULL,
  decision_payload_json JSON NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_offer_decisions_journey (journey_id),
  INDEX idx_offer_decisions_client (client_id),
  INDEX idx_offer_decisions_status (decision_status),
  CONSTRAINT fk_offer_decisions_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_offer_decisions_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_offer_decisions_bureau FOREIGN KEY (bureau_check_id) REFERENCES bureau_checks(id) ON DELETE SET NULL,
  CONSTRAINT fk_offer_decisions_aa FOREIGN KEY (aa_session_id) REFERENCES aa_sessions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS loan_accounts (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_id VARCHAR(32) NOT NULL UNIQUE,
  client_id BIGINT NOT NULL,
  journey_id BIGINT NOT NULL,
  offer_decision_id BIGINT NULL,
  current_stage ENUM('EMAIL_AADHAAR_VERIFIED', 'SUMMARY_CONFIRMED', 'DISBURSEMENT_READY', 'DISBURSED', 'ACTIVE', 'PARTIALLY_PAID', 'CLOSED', 'DEFAULTED', 'CANCELLED') NOT NULL DEFAULT 'EMAIL_AADHAAR_VERIFIED',
  bank_name VARCHAR(100) NULL,
  account_last4 VARCHAR(4) NULL,
  ifsc_code VARCHAR(11) NULL,
  sanctioned_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  processing_fee DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  net_disbursed_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  tenure_days INT NOT NULL DEFAULT 30,
  interest_rate_daily DECIMAL(8,5) NOT NULL DEFAULT 0,
  total_interest_charge DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_repayment_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  repayment_due_date DATE NULL,
  sanction_letter_html LONGTEXT NULL,
  sanction_letter_sent_at DATETIME NULL,
  sanctioned_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  disbursed_at DATETIME NULL,
  last_payment_at DATETIME NULL,
  closed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_loan_accounts_client (client_id),
  INDEX idx_loan_accounts_journey (journey_id),
  INDEX idx_loan_accounts_stage (current_stage),
  INDEX idx_loan_accounts_due_date (repayment_due_date),
  CONSTRAINT fk_loan_accounts_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_loan_accounts_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE CASCADE,
  CONSTRAINT fk_loan_accounts_offer FOREIGN KEY (offer_decision_id) REFERENCES offer_decisions(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sanction_letter_documents (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_id VARCHAR(32) NOT NULL UNIQUE,
  user_id BIGINT NULL,
  document_status ENUM('GENERATED','AVAILABLE','SENT') NOT NULL DEFAULT 'GENERATED',
  sanction_letter_html LONGTEXT NULL,
  pdf_relative_path VARCHAR(512) NULL,
  pdf_sha256 VARCHAR(64) NULL,
  pdf_size_bytes INT NULL,
  generated_source VARCHAR(32) NOT NULL DEFAULT 'PDF_GENERATION',
  generated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_sanction_letter_documents_user_id (user_id),
  INDEX idx_sanction_letter_documents_status (document_status)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS sanction_letter_links (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_id VARCHAR(32) NOT NULL UNIQUE,
  user_id BIGINT NULL,
  view_url TEXT NOT NULL,
  download_url TEXT NOT NULL,
  token_expires_at DATETIME NOT NULL,
  generated_source VARCHAR(32) NOT NULL DEFAULT 'JOURNEY_HTML',
  generated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_sanction_letter_links_user_id (user_id),
  INDEX idx_sanction_letter_links_token_expires_at (token_expires_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS loan_disbursals (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_account_id BIGINT NOT NULL,
  disbursal_type ENUM('BANK_TRANSFER', 'VOUCHER') NOT NULL DEFAULT 'VOUCHER',
  disbursal_status ENUM('PENDING', 'PROCESSING', 'SUCCESS', 'FAILED') NOT NULL DEFAULT 'PENDING',
  provider_name VARCHAR(64) NULL,
  provider_reference_id VARCHAR(128) NULL,
  product_id VARCHAR(120) NULL,
  product_title VARCHAR(255) NULL,
  amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  denomination_details_json JSON NULL,
  customer_details_json JSON NULL,
  recipient_details_json JSON NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  failure_reason VARCHAR(255) NULL,
  disbursed_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_loan_disbursals_loan (loan_account_id),
  INDEX idx_loan_disbursals_status (disbursal_status),
  CONSTRAINT fk_loan_disbursals_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS repayment_schedule (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_account_id BIGINT NOT NULL,
  installment_no INT NOT NULL DEFAULT 1,
  due_date DATE NOT NULL,
  principal_due DECIMAL(15,2) NOT NULL DEFAULT 0,
  interest_due DECIMAL(15,2) NOT NULL DEFAULT 0,
  processing_fee_due DECIMAL(15,2) NOT NULL DEFAULT 0,
  gst_due DECIMAL(15,2) NOT NULL DEFAULT 0,
  penalty_due DECIMAL(15,2) NOT NULL DEFAULT 0,
  total_due DECIMAL(15,2) NOT NULL DEFAULT 0,
  schedule_status ENUM('DUE', 'PARTIALLY_PAID', 'PAID', 'OVERDUE', 'WAIVED') NOT NULL DEFAULT 'DUE',
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_repayment_schedule_loan_installment (loan_account_id, installment_no),
  INDEX idx_repayment_schedule_due_date (due_date),
  INDEX idx_repayment_schedule_status (schedule_status),
  CONSTRAINT fk_repayment_schedule_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payment_orders (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_account_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  order_ref VARCHAR(64) NOT NULL UNIQUE,
  provider_name VARCHAR(32) NOT NULL DEFAULT 'PAYU',
  requested_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  payable_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  order_status ENUM('PENDING', 'INITIATED', 'SUCCESS', 'FAILED', 'CANCELLED') NOT NULL DEFAULT 'PENDING',
  provider_reference_id VARCHAR(128) NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  error_message TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_payment_orders_loan (loan_account_id),
  INDEX idx_payment_orders_client (client_id),
  INDEX idx_payment_orders_status (order_status),
  CONSTRAINT fk_payment_orders_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_payment_orders_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payment_transactions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_account_id BIGINT NOT NULL,
  payment_order_id BIGINT NULL,
  client_id BIGINT NOT NULL,
  txn_ref VARCHAR(64) NOT NULL UNIQUE,
  provider_name VARCHAR(32) NOT NULL DEFAULT 'PAYU',
  provider_reference_id VARCHAR(128) NULL,
  amount_received DECIMAL(15,2) NOT NULL DEFAULT 0,
  transaction_status ENUM('PENDING', 'SUCCESS', 'FAILED', 'REVERSED') NOT NULL DEFAULT 'PENDING',
  paid_at DATETIME NULL,
  request_payload JSON NULL,
  response_payload JSON NULL,
  error_message TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_payment_txn_loan (loan_account_id),
  INDEX idx_payment_txn_client (client_id),
  INDEX idx_payment_txn_status (transaction_status),
  CONSTRAINT fk_payment_txn_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_payment_txn_order FOREIGN KEY (payment_order_id) REFERENCES payment_orders(id) ON DELETE SET NULL,
  CONSTRAINT fk_payment_txn_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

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
  amount DECIMAL(15,2) NULL,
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
  CONSTRAINT fk_payu_webhook_client FOREIGN KEY (user_id) REFERENCES clients(id) ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT fk_payu_webhook_loan FOREIGN KEY (loan_id) REFERENCES loan_accounts(loan_id) ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS payment_allocations (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  payment_transaction_id BIGINT NOT NULL,
  loan_account_id BIGINT NOT NULL,
  schedule_id BIGINT NULL,
  allocation_type ENUM('PRINCIPAL', 'INTEREST', 'PROCESSING_FEE', 'GST', 'PENALTY', 'OTHER', 'EXTRA') NOT NULL,
  allocated_amount DECIMAL(15,2) NOT NULL DEFAULT 0,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_payment_allocations_txn (payment_transaction_id),
  INDEX idx_payment_allocations_loan (loan_account_id),
  INDEX idx_payment_allocations_type (allocation_type),
  CONSTRAINT fk_payment_allocations_txn FOREIGN KEY (payment_transaction_id) REFERENCES payment_transactions(id) ON DELETE CASCADE,
  CONSTRAINT fk_payment_allocations_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_payment_allocations_schedule FOREIGN KEY (schedule_id) REFERENCES repayment_schedule(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS collection_cases (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  loan_account_id BIGINT NOT NULL,
  client_id BIGINT NOT NULL,
  case_status ENUM('OPEN', 'IN_PROGRESS', 'PROMISE_TO_PAY', 'RESOLVED', 'CLOSED', 'LEGAL') NOT NULL DEFAULT 'OPEN',
  bucket_code VARCHAR(32) NULL,
  days_past_due INT NOT NULL DEFAULT 0,
  total_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
  principal_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
  interest_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
  fee_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
  penalty_outstanding DECIMAL(15,2) NOT NULL DEFAULT 0,
  customer_name VARCHAR(255) NULL,
  mobile_number VARCHAR(20) NULL,
  pan_number VARCHAR(10) NULL,
  aadhaar_last4 VARCHAR(4) NULL,
  disbursed_at DATETIME NULL,
  due_date DATE NULL,
  sanctioned_amount DECIMAL(15,2) NULL,
  disbursed_amount DECIMAL(15,2) NULL,
  interest_rate_value DECIMAL(8,5) NULL,
  interest_rate_unit VARCHAR(16) NULL,
  interest_amount DECIMAL(15,2) NULL,
  penalty_rate_value DECIMAL(8,5) NULL,
  penalty_rate_unit VARCHAR(16) NULL,
  penalty_amount DECIMAL(15,2) NULL,
  assigned_to VARCHAR(120) NULL,
  last_contact_at DATETIME NULL,
  next_follow_up_at DATETIME NULL,
  notes TEXT NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uniq_collection_case_loan (loan_account_id),
  INDEX idx_collection_cases_status (case_status),
  INDEX idx_collection_cases_dpd (days_past_due),
  INDEX idx_collection_cases_follow_up (next_follow_up_at),
  CONSTRAINT fk_collection_cases_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE CASCADE,
  CONSTRAINT fk_collection_cases_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS collection_interactions (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  collection_case_id BIGINT NOT NULL,
  interaction_type ENUM('CALL', 'SMS', 'EMAIL', 'WHATSAPP', 'VISIT', 'NOTE') NOT NULL DEFAULT 'CALL',
  interaction_status ENUM('CONNECTED', 'NO_ANSWER', 'PROMISE_TO_PAY', 'REFUSED', 'FOLLOW_UP', 'RECORDED') NOT NULL DEFAULT 'RECORDED',
  interaction_summary VARCHAR(255) NULL,
  promise_to_pay_date DATE NULL,
  promise_to_pay_amount DECIMAL(15,2) NULL,
  agent_name VARCHAR(120) NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_collection_interactions_case (collection_case_id),
  INDEX idx_collection_interactions_status (interaction_status),
  CONSTRAINT fk_collection_interactions_case FOREIGN KEY (collection_case_id) REFERENCES collection_cases(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS support_cases (
  id BIGINT AUTO_INCREMENT PRIMARY KEY,
  client_id BIGINT NOT NULL,
  journey_id BIGINT NULL,
  loan_account_id BIGINT NULL,
  issue_category ENUM('LOGIN', 'KYC', 'DIGILOCKER', 'FACE_MATCH', 'BANK_VERIFICATION', 'LOAN_JOURNEY', 'DISBURSAL', 'PAYMENT', 'COLLECTIONS', 'OTHER') NOT NULL DEFAULT 'OTHER',
  priority ENUM('LOW', 'MEDIUM', 'HIGH', 'CRITICAL') NOT NULL DEFAULT 'MEDIUM',
  case_status ENUM('OPEN', 'IN_PROGRESS', 'WAITING_ON_CUSTOMER', 'RESOLVED', 'CLOSED') NOT NULL DEFAULT 'OPEN',
  summary VARCHAR(255) NOT NULL,
  details TEXT NULL,
  assigned_to VARCHAR(120) NULL,
  opened_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at DATETIME NULL,
  created_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_support_cases_client (client_id),
  INDEX idx_support_cases_status (case_status),
  INDEX idx_support_cases_priority (priority),
  CONSTRAINT fk_support_cases_client FOREIGN KEY (client_id) REFERENCES clients(id) ON DELETE CASCADE,
  CONSTRAINT fk_support_cases_journey FOREIGN KEY (journey_id) REFERENCES journey_sessions(id) ON DELETE SET NULL,
  CONSTRAINT fk_support_cases_loan FOREIGN KEY (loan_account_id) REFERENCES loan_accounts(id) ON DELETE SET NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE OR REPLACE VIEW vw_support_client_journey_overview AS
SELECT
  c.id AS client_id,
  c.client_ref,
  c.full_name,
  c.mobile_number,
  c.pan_number,
  c.email,
  c.lifecycle_status,
  c.risk_level,
  js.id AS journey_id,
  js.journey_ref,
  js.status AS journey_status,
  js.current_step_code,
  js.current_step_number,
  js.started_at,
  js.last_activity_at,
  TIMESTAMPDIFF(HOUR, js.last_activity_at, NOW()) AS hours_since_last_activity,
  la.loan_id,
  la.current_stage AS loan_stage,
  la.sanctioned_amount,
  la.net_disbursed_amount,
  la.total_repayment_amount,
  la.repayment_due_date
FROM clients c
LEFT JOIN journey_sessions js ON js.id = c.latest_journey_id
LEFT JOIN loan_accounts la ON la.journey_id = js.id;

CREATE OR REPLACE VIEW vw_support_incomplete_journeys AS
SELECT
  js.id AS journey_id,
  js.journey_ref,
  c.client_ref,
  c.full_name,
  c.mobile_number,
  c.pan_number,
  js.current_step_code,
  js.current_step_number,
  js.status,
  js.last_error_code,
  js.last_error_message,
  js.started_at,
  js.last_activity_at,
  TIMESTAMPDIFF(MINUTE, js.last_activity_at, NOW()) AS idle_minutes
FROM journey_sessions js
INNER JOIN clients c ON c.id = js.client_id
WHERE js.status IN ('ACTIVE', 'ABANDONED', 'REJECTED')
  AND js.completed_at IS NULL;

CREATE OR REPLACE VIEW vw_collections_loan_balance AS
SELECT
  la.id AS loan_account_id,
  la.loan_id,
  la.client_id,
  c.full_name,
  c.full_name AS customer_name,
  c.mobile_number,
  la.current_stage,
  la.net_disbursed_amount,
  COALESCE(la.net_disbursed_amount, la.total_repayment_amount) AS disbursed_amount,
  la.total_interest_charge,
  la.total_repayment_amount,
  COALESCE(SUM(CASE WHEN pa.allocation_type = 'PRINCIPAL' THEN pa.allocated_amount ELSE 0 END), 0) AS principal_paid,
  COALESCE(SUM(CASE WHEN pa.allocation_type = 'INTEREST' THEN pa.allocated_amount ELSE 0 END), 0) AS interest_paid,
  COALESCE(SUM(CASE WHEN pa.allocation_type IN ('PROCESSING_FEE', 'GST', 'PENALTY', 'OTHER') THEN pa.allocated_amount ELSE 0 END), 0) AS charges_paid,
  COALESCE(SUM(CASE WHEN pa.allocation_type = 'EXTRA' THEN pa.allocated_amount ELSE 0 END), 0) AS extra_paid,
  COALESCE(SUM(pa.allocated_amount), 0) AS total_paid,
  GREATEST(la.net_disbursed_amount - COALESCE(SUM(CASE WHEN pa.allocation_type = 'PRINCIPAL' THEN pa.allocated_amount ELSE 0 END), 0), 0) AS principal_outstanding,
  GREATEST(la.total_interest_charge - COALESCE(SUM(CASE WHEN pa.allocation_type = 'INTEREST' THEN pa.allocated_amount ELSE 0 END), 0), 0) AS interest_outstanding,
  GREATEST(
    la.total_repayment_amount - COALESCE(SUM(pa.allocated_amount), 0),
    0
  ) AS total_outstanding,
  la.repayment_due_date,
  la.repayment_due_date AS due_date,
  GREATEST(DATEDIFF(CURDATE(), la.repayment_due_date), 0) AS days_past_due,
  la.tenure_days AS collection_tenure_days,
  la.last_payment_at
FROM loan_accounts la
INNER JOIN clients c ON c.id = la.client_id
LEFT JOIN payment_allocations pa ON pa.loan_account_id = la.id
GROUP BY
  la.id,
  la.loan_id,
  la.client_id,
  c.full_name,
  c.mobile_number,
  la.current_stage,
  la.net_disbursed_amount,
  la.total_interest_charge,
  la.total_repayment_amount,
  la.repayment_due_date,
  la.last_payment_at;

CREATE OR REPLACE VIEW vw_collection_queue AS
SELECT
  v.loan_account_id,
  v.loan_id,
  v.client_id,
  v.full_name,
  v.mobile_number,
  v.total_paid,
  v.principal_paid,
  v.interest_paid,
  v.principal_outstanding,
  v.interest_outstanding,
  v.total_outstanding,
  v.days_past_due,
  CASE
    WHEN v.total_outstanding <= 0 THEN 'PAID'
    WHEN v.total_paid > 0 THEN 'PARTIAL'
    ELSE 'UNPAID'
  END AS payment_state,
  CASE
    WHEN v.days_past_due >= 90 THEN '90+'
    WHEN v.days_past_due >= 60 THEN '60+'
    WHEN v.days_past_due >= 30 THEN '30+'
    WHEN v.days_past_due > 0 THEN '1-29'
    ELSE 'CURRENT'
  END AS collection_bucket
FROM vw_collections_loan_balance v
WHERE v.total_outstanding > 0;
