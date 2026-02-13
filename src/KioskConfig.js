// Kiosk Configuration
// This file ideally is tailored for each deployed kiosk machine.
// In a real world scenario, this ID might come from a hardware fingerprint, 
// a local config file, or an environment variable unique to the machine.

const KioskConfig = {
    KIOSK_ID: process.env.REACT_APP_KIOSK_ID || 1, // Defaulting to 1 for this dev instance
    LOCATION_NAME: "Main Branch Lobby"
};

export default KioskConfig;
