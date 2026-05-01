const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('KioskBridge', {
    getConfig: () => ipcRenderer.invoke('kiosk:get-config'),
    requestAdminExit: () => ipcRenderer.invoke('kiosk:request-admin-exit'),
    launchPayuCheckout: (params) => ipcRenderer.invoke('kiosk:launch-payu-checkout', params),
    launchExternalJourney: (params) => ipcRenderer.invoke('kiosk:launch-external-journey', params),
    generateSanctionLetterPdf: (params) => ipcRenderer.invoke('kiosk:generate-sanction-letter-pdf', params),
    onSystemEvent: (callback) => {
        if (typeof callback !== 'function') {
            return () => {};
        }

        const listener = (_event, payload) => callback(payload);
        ipcRenderer.on('kiosk:system-event', listener);
        return () => {
            ipcRenderer.removeListener('kiosk:system-event', listener);
        };
    }
});
