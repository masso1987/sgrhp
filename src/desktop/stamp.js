"use strict";
/*
 * Mention de licence en petits caractères sur tous les documents produits par la version
 * Windows : bulletins de paie, factures, états et rapports (PDF), classeurs Excel (pied de page
 * d'impression + propriétés du fichier). Aucun générateur n'est modifié : PDFKit, ExcelJS et
 * SheetJS sont enveloppés une seule fois au démarrage.
 */
let textFn = () => "";

function line() { const t = textFn(); return t ? String(t) : ""; }

function patchPdfkit() {
  const PDFDocument = require("pdfkit");
  const P = PDFDocument.prototype;
  if (P.__mbokaStamp) return;
  const orig = P.addPage;
  P.addPage = function (...args) {
    const r = orig.apply(this, args);
    const txt = line();
    if (!txt || this.__noStamp) return r;
    const page = this.page, x = this.x, y = this.y, font = this._font, size = this._fontSize, mb = page.margins.bottom;
    try {
      page.margins.bottom = 0;                       // écrire sous la marge sans déclencher de nouvelle page
      this.save();
      this.font("Helvetica").fontSize(5.5).fillColor("#7a7a7a", 1)
        .text(txt, 20, page.height - 11, { width: page.width - 40, align: "center", lineBreak: false, height: 8 });
      this.restore();
    } catch (e) { /* jamais bloquant */ }
    finally { page.margins.bottom = mb; this._font = font; this._fontSize = size; this.x = x; this.y = y; }
    return r;
  };
  P.__mbokaStamp = true;
}

function patchExceljs() {
  let XLSX; try { XLSX = require("exceljs/lib/xlsx/xlsx"); } catch (e) { return; }
  const P = XLSX.prototype; if (P.__mbokaStamp) return;
  const mark = (x) => { const t = line(); if (!t) return; const wb = x.workbook; if (!wb) return;
    wb.company = t;
    (wb.worksheets || []).forEach(ws => { ws.headerFooter = ws.headerFooter || {};
      if (!ws.headerFooter.oddFooter) ws.headerFooter.oddFooter = "&L&6" + t.replace(/&/g, "&&") + "&R&6&P / &N"; }); };
  for (const m of ["write", "writeBuffer", "writeFile"]) { const o = P[m]; if (o) P[m] = function (...a) { try { mark(this); } catch (e) {} return o.apply(this, a); }; }
  P.__mbokaStamp = true;
}

function patchSheetjs() {
  let X; try { X = require("xlsx"); } catch (e) { return; }
  if (X.__mbokaStamp) return;
  const mark = (wb) => { const t = line(); if (t && wb) wb.Props = Object.assign({}, wb.Props, { Company: t, Comments: t }); };
  for (const m of ["write", "writeFile"]) { const o = X[m]; if (o) X[m] = function (wb, ...a) { try { mark(wb); } catch (e) {} return o.call(this, wb, ...a); }; }
  X.__mbokaStamp = true;
}

function install(fn) { textFn = fn; patchPdfkit(); patchExceljs(); patchSheetjs(); }

module.exports = { install };
