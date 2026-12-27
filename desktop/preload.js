"use strict";
/*
 * Pont minimal entre les écrans « Base de données » (stockage.html) et « Réseau local » (reseau.html) et le lanceur.
 * Seules ces fonctions sont exposées ; le lanceur vérifie l'adresse de la page appelante
 * et, après la première configuration, la session administrateur.
 */
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("mbokaStockage", {
  get: (token) => ipcRenderer.invoke("storage:get", token),
  test: (token, cfg) => ipcRenderer.invoke("storage:test", token, cfg),
  apply: (token, cfg) => ipcRenderer.invoke("storage:apply", token, cfg),
});
contextBridge.exposeInMainWorld("mbokaReseau", {
  open: () => ipcRenderer.invoke("net:open"),
  get: () => ipcRenderer.invoke("net:get"),
  probe: (cfg) => ipcRenderer.invoke("net:probe", cfg),
  apply: (cfg) => ipcRenderer.invoke("net:apply", cfg),
});
