/* Version Windows : bandeau d'état de la licence en bas de l'application (ajouté par le serveur local). */
(function () {
  function show() {
    fetch("/api/desktop/state").then(r => r.json()).then(s => {
      const L = s.licence || {}; let bar = document.getElementById("mbkLicBar");
      if (L.state === "ok") { if (bar) bar.remove(); return; }
      if (!bar) { bar = document.createElement("div"); bar.id = "mbkLicBar"; document.body.prepend(bar); }
      const red = L.readOnly;
      bar.style.cssText = "position:fixed;bottom:0;left:0;right:0;z-index:99999;padding:8px 14px;font:600 13px Inter,'Segoe UI',sans-serif;display:flex;gap:12px;align-items:center;" +
        (red ? "background:#fee2e2;color:#991b1b;border-top:1px solid #fca5a5" : "background:#fef3c7;color:#92400e;border-top:1px solid #fcd34d");
      bar.textContent = L.message || (red ? "Licence non valable : consultation seule." : "Licence à vérifier");
      const a = document.createElement("a"); a.href = "/desktop/licence.html"; a.textContent = "Gérer la licence";
      a.style.cssText = "margin-left:auto;color:inherit;text-decoration:underline"; bar.appendChild(a);
    }).catch(() => {});
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", show); else show();
  setInterval(show, 10 * 60 * 1000);
})();
