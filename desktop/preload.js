"use strict";
/*
 * Pont minimal entre l'écran « Base de données » (src/desktop/ui/stockage.html) et le lanceur.
 * Seules ces trois fonctions sont exposées ; le lanceur vérifie l'adresse de la page appelante
 * et, après la première configuration, la session administrateur.
 */
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("mbokaStockage", {
  get: (token) => ipcRenderer.invoke("storage:get", token),
  test: (token, cfg) => ipcRenderer.invoke("storage:test", token, cfg),
  apply: (token, cfg) => ipcRenderer.invoke("storage:apply", token, cfg),
});
