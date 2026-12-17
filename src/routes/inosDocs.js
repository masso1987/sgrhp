/* Pointage INOS : rendu des documents (semaine, récap des pointages, récap pour la paie)
 * en PDF, Word (.docx) et Excel (.xlsx) à partir d'une même description de tableau :
 *   spec = { orientation, company, title, head: [[{ t, cs, rs }]], body: [[texte]], total: [[{ t, cs }]],
 *            colW: [largeurs relatives], legend: [textes], signatures: [textes], logo: dataURL? }
 * La mise en page reprend les documents Word du client (fusions de cellules, signatures en pied). */
const PizZip = require("pizzip");

/** Grille : pour chaque ligne d'en-tête, la position (colonne) de chaque cellule et les cellules couvertes par un rowspan. */
function layoutHead(head, ncols) {
  const occ = head.map(() => new Array(ncols).fill(null));
  const placed = [];
  head.forEach((row, r) => {
    let c = 0;
    for (const cell of row) {
      while (c < ncols && occ[r][c]) c++;
      const cs = cell.cs || 1, rs = cell.rs || 1;
      const p = { r, c, cs, rs, t: cell.t == null ? "" : String(cell.t), bold: cell.bold !== false };
      placed.push(p);
      for (let i = 0; i < rs; i++) for (let j = 0; j < cs; j++) if (occ[r + i]) occ[r + i][c + j] = { p, start: i === 0 && j === 0, cont: i > 0 };
      c += cs;
    }
  });
  return { occ, placed };
}
const rowCells = (row) => row.map(x => (x && typeof x === "object") ? x : { t: x == null ? "" : String(x) });

/* ------------------------------ PDF ------------------------------ */
function toPdf(spec) {
  const PDFDocument = require("pdfkit");
  const land = spec.orientation === "landscape";
  const doc = new PDFDocument({ size: "A4", layout: land ? "landscape" : "portrait", margin: 24 });
  const chunks = []; doc.on("data", (b) => chunks.push(b));
  const done = new Promise((ok) => doc.on("end", () => ok(Buffer.concat(chunks))));
  const W = doc.page.width - 48, X0 = 24;
  const ncols = spec.colW.length, sumW = spec.colW.reduce((a, b) => a + b, 0);
  const xs = [X0]; spec.colW.forEach((w) => xs.push(xs[xs.length - 1] + (w / sumW) * W));
  const fs = spec.fontSize || (land ? 6.5 : 8);
  let y = 24;
  const header = () => {
    if (spec.logo) { try { const b = Buffer.from(String(spec.logo).split(",")[1], "base64"); doc.image(b, X0, y, { fit: [70, 40] }); } catch (e) {} }
    doc.font("Helvetica-Bold").fontSize(11).text(spec.company || "", X0 + 80, y + 4, { width: W - 160, align: "center" });
    y += 46;
  };
  const drawCell = (x1, x2, y1, h, t, bold, fill) => {
    if (fill) doc.save().rect(x1, y1, x2 - x1, h).fill(fill).restore();
    doc.lineWidth(0.5).rect(x1, y1, x2 - x1, h).stroke();
    doc.font(bold ? "Helvetica-Bold" : "Helvetica").fontSize(fs);
    const th = doc.heightOfString(t, { width: x2 - x1 - 3 });
    doc.text(t, x1 + 1.5, y1 + Math.max(1, (h - th) / 2), { width: x2 - x1 - 3, align: "center" });
  };
  header();
  doc.font("Helvetica-Bold").fontSize(10).text(spec.title, X0, y, { width: W, align: "center" }); y += 18;
  const rh = fs * (land ? 2 : 2.3);
  const drawHead = () => {
    const { placed } = layoutHead(spec.head, ncols);
    const hh = spec.head.map(() => rh);
    for (const p of placed) {
      const yy = y + hh.slice(0, p.r).reduce((a, b) => a + b, 0);
      const h = hh.slice(p.r, p.r + p.rs).reduce((a, b) => a + b, 0);
      drawCell(xs[p.c], xs[p.c + p.cs], yy, h, p.t, true, "#e5e7eb");
    }
    y += hh.reduce((a, b) => a + b, 0);
  };
  drawHead();
  const bottom = doc.page.height - 24 - 60;
  const drawRow = (row, bold) => {
    const cells = rowCells(row);
    if (y + rh > bottom) { doc.addPage(); y = 24; drawHead(); }
    let c = 0;
    for (const cell of cells) { const cs = cell.cs || 1; drawCell(xs[c], xs[c + cs], y, rh, String(cell.t), bold || cell.bold, null); c += cs; }
    y += rh;
  };
  for (const row of spec.body) drawRow(row, false);
  for (const row of spec.total || []) drawRow(row, true);
  y += 8;
  doc.font("Helvetica").fontSize(fs + 0.5);
  for (const l of spec.legend || []) { doc.text(l, X0, y, { width: W }); y += fs + 6; }
  y += 10;
  if (spec.signatures && spec.signatures.length) {
    const n = spec.signatures.length, cw = W / n;
    doc.font("Helvetica-Bold").fontSize(fs + 1.5);
    spec.signatures.forEach((s, i) => doc.text(s, X0 + i * cw, y, { width: cw, align: "center" }));
  }
  doc.end();
  return done;
}

/* ------------------------------ DOCX ------------------------------ */
const xe = (t) => String(t == null ? "" : t).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
function toDocx(spec) {
  const land = spec.orientation === "landscape";
  const pageW = land ? 16838 : 11906, pageH = land ? 11906 : 16838, mar = 567;
  const ncols = spec.colW.length, sumW = spec.colW.reduce((a, b) => a + b, 0);
  const tw = pageW - 2 * mar;
  const gw = spec.colW.map((w) => Math.floor((w / sumW) * tw));
  const sz = land ? 12 : 16; // demi-points
  const run = (t, bold, s) => `<w:r><w:rPr>${bold ? "<w:b/>" : ""}<w:sz w:val="${s || sz}"/><w:szCs w:val="${s || sz}"/></w:rPr><w:t xml:space="preserve">${xe(t)}</w:t></w:r>`;
  const p = (t, bold, align, s) => `<w:p><w:pPr><w:spacing w:before="0" w:after="0"/>${align ? `<w:jc w:val="${align}"/>` : ""}</w:pPr>${t === "" ? "" : run(t, bold, s)}</w:p>`;
  const tc = (c, cs, t, bold, vm, shade) => {
    const w = gw.slice(c, c + cs).reduce((a, b) => a + b, 0);
    return `<w:tc><w:tcPr><w:tcW w:w="${w}" w:type="dxa"/>${cs > 1 ? `<w:gridSpan w:val="${cs}"/>` : ""}${vm === "restart" ? '<w:vMerge w:val="restart"/>' : vm === "cont" ? "<w:vMerge/>" : ""}${shade ? '<w:shd w:val="clear" w:color="auto" w:fill="E5E7EB"/>' : ""}<w:vAlign w:val="center"/></w:tcPr>${p(vm === "cont" ? "" : t, bold, "center")}</w:tc>`;
  };
  const { occ } = layoutHead(spec.head, ncols);
  let rows = "";
  spec.head.forEach((_, r) => {
    let cells = ""; let c = 0;
    while (c < ncols) {
      const o = occ[r][c];
      if (!o) { cells += tc(c, 1, "", true, null, true); c++; continue; }
      const P = o.p;
      if (P.r === r) cells += tc(c, P.cs, P.t, true, P.rs > 1 ? "restart" : null, true);
      else cells += tc(c, P.cs, "", true, "cont", true);
      c += P.cs;
    }
    rows += `<w:tr><w:trPr><w:tblHeader/></w:trPr>${cells}</w:tr>`;
  });
  const bodyRow = (row, bold) => { let c = 0, cells = ""; for (const cell of rowCells(row)) { const cs = cell.cs || 1; cells += tc(c, cs, cell.t, bold || cell.bold, null, false); c += cs; } return `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells}</w:tr>`; };
  for (const row of spec.body) rows += bodyRow(row, false);
  for (const row of spec.total || []) rows += bodyRow(row, true);
  const border = (n) => `<w:${n} w:val="single" w:sz="4" w:space="0" w:color="000000"/>`;
  const tbl = `<w:tbl><w:tblPr><w:tblW w:w="${tw}" w:type="dxa"/><w:jc w:val="center"/><w:tblBorders>${["top", "left", "bottom", "right", "insideH", "insideV"].map(border).join("")}</w:tblBorders><w:tblLayout w:type="fixed"/><w:tblCellMar><w:left w:w="20" w:type="dxa"/><w:right w:w="20" w:type="dxa"/></w:tblCellMar></w:tblPr><w:tblGrid>${gw.map((w) => `<w:gridCol w:w="${w}"/>`).join("")}</w:tblGrid>${rows}</w:tbl>`;
  // Signatures : tableau sans bordure, une colonne par signataire.
  const sig = (spec.signatures || []).length ? `<w:tbl><w:tblPr><w:tblW w:w="${tw}" w:type="dxa"/><w:tblLayout w:type="fixed"/></w:tblPr><w:tblGrid>${spec.signatures.map(() => `<w:gridCol w:w="${Math.floor(tw / spec.signatures.length)}"/>`).join("")}</w:tblGrid><w:tr>${spec.signatures.map((s) => `<w:tc><w:tcPr><w:tcW w:w="${Math.floor(tw / spec.signatures.length)}" w:type="dxa"/></w:tcPr>${p(s, true, "center", sz + 6)}</w:tc>`).join("")}</w:tr></w:tbl>` : "";
  const body = p(spec.company || "", true, "center", 24) + p("", false) + p(spec.title, true, "center", 22) + p("", false) + tbl + p("", false)
    + (spec.legend || []).map((l) => p(l, false, null, sz + 2)).join("") + p("", false) + sig;
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${body}<w:sectPr><w:pgSz w:w="${pageW}" w:h="${pageH}"${land ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="${mar}" w:right="${mar}" w:bottom="${mar}" w:left="${mar}" w:header="300" w:footer="300" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const zip = new PizZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", documentXml);
  return Promise.resolve(zip.generate({ type: "nodebuffer" }));
}

/* ------------------------------ XLSX ------------------------------ */
async function toXlsx(spec) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook();
  const land = spec.orientation === "landscape";
  const ws = wb.addWorksheet(spec.sheet || "Pointage", { pageSetup: { paperSize: 9, orientation: land ? "landscape" : "portrait", fitToPage: true, fitToWidth: 1, fitToHeight: 0, margins: { left: 0.3, right: 0.3, top: 0.4, bottom: 0.4, header: 0.2, footer: 0.2 } } });
  const ncols = spec.colW.length;
  ws.columns = spec.colW.map((w) => ({ width: Math.max(3, w * 1.1) }));
  const thin = { style: "thin" }, B = { top: thin, left: thin, bottom: thin, right: thin };
  const font = { name: "Calibri", size: land ? 8 : 10 };
  let r = 1;
  if (spec.logo) { try { const m = String(spec.logo).match(/^data:image\/(png|jpeg);base64,(.*)$/); if (m) { const imgId = wb.addImage({ base64: m[2], extension: m[1] }); ws.addImage(imgId, { tl: { col: 0, row: 0 }, ext: { width: 90, height: 45 } }); } } catch (e) {} }
  ws.mergeCells(r, 1, r, ncols); Object.assign(ws.getCell(r, 1), { value: spec.company || "" }); ws.getCell(r, 1).font = { bold: true, size: 13 }; ws.getCell(r, 1).alignment = { horizontal: "center" }; ws.getRow(r).height = 36; r += 2;
  ws.mergeCells(r, 1, r, ncols); ws.getCell(r, 1).value = spec.title; ws.getCell(r, 1).font = { bold: true, size: 11 }; ws.getCell(r, 1).alignment = { horizontal: "center", wrapText: true }; ws.getRow(r).height = 20; r += 1;
  const { placed, occ } = layoutHead(spec.head, ncols);
  const r0 = r;
  for (let i = 0; i < spec.head.length; i++) for (let c = 0; c < ncols; c++) { const cell = ws.getCell(r0 + i, c + 1); cell.border = B; cell.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFE5E7EB" } }; }
  for (const p of placed) {
    if (p.cs > 1 || p.rs > 1) ws.mergeCells(r0 + p.r, p.c + 1, r0 + p.r + p.rs - 1, p.c + p.cs);
    const cell = ws.getCell(r0 + p.r, p.c + 1);
    cell.value = p.t; cell.font = Object.assign({}, font, { bold: true }); cell.alignment = { horizontal: "center", vertical: "middle", wrapText: true };
  }
  void occ;
  r += spec.head.length;
  const put = (row, bold) => {
    let c = 1;
    for (const cell of rowCells(row)) {
      const cs = cell.cs || 1;
      for (let j = 0; j < cs; j++) ws.getCell(r, c + j).border = B;
      if (cs > 1) ws.mergeCells(r, c, r, c + cs - 1);
      const x = ws.getCell(r, c);
      x.value = cell.t; x.font = Object.assign({}, font, { bold: !!(bold || cell.bold) }); x.alignment = { horizontal: c === 2 ? "left" : "center", vertical: "middle" };
      c += cs;
    }
    r++;
  };
  for (const row of spec.body) put(row, false);
  for (const row of spec.total || []) put(row, true);
  r++;
  for (const l of spec.legend || []) { ws.mergeCells(r, 1, r, ncols); ws.getCell(r, 1).value = l; ws.getCell(r, 1).font = font; r++; }
  r++;
  const sigs = spec.signatures || [];
  if (sigs.length) { const step = Math.floor(ncols / sigs.length); sigs.forEach((s, i) => { const c = 1 + i * step; ws.mergeCells(r, c, r, Math.min(ncols, c + step - 1)); const x = ws.getCell(r, c); x.value = s; x.font = { bold: true, size: 11 }; x.alignment = { horizontal: "center" }; }); }
  ws.pageSetup.printTitlesRow = `${r0}:${r0 + spec.head.length - 1}`;
  return wb.xlsx.writeBuffer().then((b) => Buffer.from(b));
}

async function render(spec, format) {
  if (format === "pdf") return { buf: await toPdf(spec), mime: "application/pdf", ext: "pdf" };
  if (format === "docx") return { buf: await toDocx(spec), mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" };
  if (format === "xlsx") return { buf: await toXlsx(spec), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" };
  throw new Error("Format inconnu");
}
module.exports = { render, layoutHead };
