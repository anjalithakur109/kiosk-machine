# 🚀 Reacher Kiosk: End-to-End Loan Flow

This document outlines the complete operational flow of the Reacher Fintech Kiosk, from administrative setup to final user disbursal.

## 📊 Process Flow Diagram

```mermaid
graph TD
    %% Styling
    classDef admin fill:#1e293b,stroke:#f97316,stroke-width:2px,color:white
    classDef user fill:#0f172a,stroke:#3b82f6,stroke-width:2px,color:white
    classDef decision fill:#8b5cf6,stroke:#7c3aed,color:white
    classDef success fill:#064e3b,stroke:#10b981,stroke-width:3px,color:#10b981

    %% 1. Administrative Setup
    subgraph "Step 0: Kiosk Initialization"
        Setup[Admin Setup Page]:::admin --> AdminLogin[Credentials & OTP]:::admin
        AdminLogin --> KioskReg[Register Kiosk ID & Location]:::admin
    end

    %% 2. User Authentication
    subgraph "Step 1: Secure Login"
        KioskReg --> Welcome[User Landing Page]:::user
        Welcome --> Login[Enter Mobile + PAN]:::user
        Login --> SendOTP[SMS OTP Security]:::user
        SendOTP --> VerifyOTP{OTP Valid?}:::user
    end

    %% 3. Eligibility & KYC
    subgraph "Step 2: Instant Eligibility"
        VerifyOTP -- Yes --> Dash[User Dashboard]:::user
        Dash --> EligCheck[Aadhaar & PAN Verification]:::user
        EligCheck --> CreditScore[CIBIL / Score Fetch]:::user
        CreditScore --> OfferCheck{Eligible?}:::decision
    end

    %% 4. Documentation
    subgraph "Step 3: Document Capture"
        OfferCheck -- Yes --> Selfie[Live Selfie Capture]:::user
        Selfie --> DocUpload[Salary Slip / ID Upload]:::user
        DocUpload --> ESign[Digital e-Sign Agreement]:::user
    end

    %% 5. Disbursal
    subgraph "Step 4: Real-time Payout"
        ESign --> FinalReview[System/Admin Audit]:::decision
        FinalReview -- Approved --> Payout[IMPS / UPI Disbursal]:::success
        Payout --> Success([Funds Disbursed!]):::success
    end

    %% Error Flows 
    VerifyOTP -- No --> Login
    OfferCheck -- No --> Dash
    FinalReview -- Rejected --> Dash
```

---

## 🛠️ Step-by-Step Technical Breakdown

### 1. Kiosk Setup (Admin)
*   **Authentication**: Multi-factor login (Pass + OTP).
*   **Geolocation**: Automatic capture of GPS coordinates to lock the kiosk to a physical location.
*   **Registry**: The station is assigned a unique `KioskID` in the `kiosks` database table.

### 2. User Login & Security
*   **Paperless**: Only requires Mobile Number and PAN. **No passwords**.
*   **Verification**: Powered by NimbusIT SMS API (60-second validity).
*   **Tracking**: Every login records the precise location coordinates.

### 3. Smart Eligibility
*   **Data Matching**: Cross-references input PAN with registered Lead data.
*   **Decision Engine**: Instant PASS/FAIL based on pre-defined credit parameters.

### 4. Zero-Contact Documentation
*   **Selfie**: Automated camera permission grant; captures high-res portrait for face-matching.
*   **Cloud Storage**: All documents are proxied through our secure backend to AWS S3.
*   **Digital Trust**: e-Sign integration eliminates the need for physical paperwork.

### 5. Final Disbursal
*   **Speed**: Driven by IMPS/UPI for sub-2-minute delivery.
*   **Verification**: High-value loans undergo a final automated system audit before triggering the bank gateway.
