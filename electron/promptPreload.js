const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('AdminExitPrompt', {
    submitPassword: (password) => ipcRenderer.invoke('kiosk:verify-admin-password', password),
    cancel: () => ipcRenderer.invoke('kiosk:cancel-admin-exit')
});
