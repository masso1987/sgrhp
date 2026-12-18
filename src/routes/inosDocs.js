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
/** Image d'une data-URL : { buf, ext, w, h } (dimensions lues dans l'en-tête PNG/JPEG), ou null. */
function img(dataUrl) {
  const m = String(dataUrl || "").match(/^data:image\/(png|jpeg);base64,(.+)$/); if (!m) return null;
  const buf = Buffer.from(m[2], "base64"); let w = 0, h = 0;
  if (m[1] === "png") { w = buf.readUInt32BE(16); h = buf.readUInt32BE(20); }
  else { for (let i = 2; i < buf.length - 9;) { if (buf[i] !== 0xFF) { i++; continue; } const mk = buf[i + 1], len = buf.readUInt16BE(i + 2);
    if (mk >= 0xC0 && mk <= 0xCF && ![0xC4, 0xC8, 0xCC].includes(mk)) { h = buf.readUInt16BE(i + 5); w = buf.readUInt16BE(i + 7); break; } i += 2 + len; } }
  return w && h ? { buf, ext: m[1] === "png" ? "png" : "jpeg", w, h } : null;
}
/** Papier à en-tête : page entière en fond (portrait) ou bandes haut/bas (paysage, Excel). */
function letterhead(spec) {
  const L = spec.letterhead || null; if (!L) return null;
  const full = img(L.full), header = img(L.header), footer = img(L.footer);
  if (!header && !full) return null;
  return { full: spec.orientation !== "landscape" ? full : null, header, footer };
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
  const LH = letterhead(spec);
  const PH = doc.page.height, PW = doc.page.width;
  let top = 24, bottom = PH - 24 - 60;
  // Habillage de chaque page : papier à en-tête (page entière ou bandes), sinon logo + raison sociale.
  const decorate = () => {
    if (!LH) return;
    if (LH.full) { doc.image(LH.full.buf, 0, 0, { width: PW, height: PH }); top = PH * 0.145; bottom = PH * 0.875; return; }
    let hh = 0, fh = 0;
    if (LH.header) { const maxH = land ? 66 : 95; const w = Math.min(W, LH.header.w * maxH / LH.header.h); hh = w * LH.header.h / LH.header.w; doc.image(LH.header.buf, X0 + (W - w) / 2, 12, { width: w, height: hh }); }
    if (LH.footer) { const maxH = land ? 30 : 40; const w = Math.min(W, LH.footer.w * maxH / LH.footer.h); fh = w * LH.footer.h / LH.footer.w; doc.image(LH.footer.buf, X0 + (W - w) / 2, PH - 10 - fh, { width: w, height: fh }); }
    top = 12 + hh + 8; bottom = PH - 10 - fh - 12;
  };
  doc.on("pageAdded", decorate);
  decorate(); y = top;
  const header = () => {
    if (LH) return;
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
  // Hauteur de ligne : réduite (jusqu'à 1,6 × la police) pour que tableau, légende et signatures tiennent sur une page.
  const nRows = spec.head.length + spec.body.length + (spec.total || []).length;
  const tail = 8 + (spec.legend || []).length * (fs + 6) + 10 + fs + 6;
  const rh = Math.max(fs * 1.6, Math.min(fs * (land ? 2 : 2.3), (bottom - y - tail) / nRows));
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
  const drawRow = (row, bold) => {
    const cells = rowCells(row);
    if (y + rh > bottom) { doc.addPage(); y = top; drawHead(); }
    let c = 0;
    for (const cell of cells) { const cs = cell.cs || 1; drawCell(xs[c], xs[c + cs], y, rh, String(cell.t), bold || cell.bold, null); c += cs; }
    y += rh;
  };
  for (const row of spec.body) drawRow(row, false);
  for (const row of spec.total || []) drawRow(row, true);
  y += 8;
  if (y + tail - 8 > bottom + 1) { doc.addPage(); y = top; }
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
  // Papier à en-tête : image en fond de page (portrait, comme les modèles du client) ou bandes d'en-tête / pied de page.
  const LH = letterhead(spec);
  const EMU = 635; // 1 twip = 635 EMU
  const NS = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';
  const pic = (rid, cx, cy, n) => `<a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${n}" name="entete${n}"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${rid}"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData></a:graphic>`;
  const inline = (rid, im, maxWtw, maxHtw, n) => { let wt = maxWtw, ht = wt * im.h / im.w; if (ht > maxHtw) { ht = maxHtw; wt = ht * im.w / im.h; } const cx = Math.round(wt * EMU), cy = Math.round(ht * EMU);
    return `<w:p><w:pPr><w:jc w:val="center"/><w:spacing w:before="0" w:after="0"/></w:pPr><w:r><w:drawing><wp:inline distT="0" distB="0" distL="0" distR="0"><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${n}" name="entete${n}"/>${pic(rid, cx, cy, n)}</wp:inline></w:drawing></w:r></w:p>`; };
  const parts = []; // { name, xml, rel: { rid, target } }
  let mTop = mar, mBot = mar, hdrRef = "";
  if (LH && LH.full) {
    const cx = Math.round(pageW * EMU), cy = Math.round(pageH * EMU);
    parts.push({ kind: "header", im: LH.full, xml: `<w:hdr ${NS}><w:p><w:r><w:drawing><wp:anchor distT="0" distB="0" distL="0" distR="0" simplePos="0" relativeHeight="251658240" behindDoc="1" locked="1" layoutInCell="1" allowOverlap="1"><wp:simplePos x="0" y="0"/><wp:positionH relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionH><wp:positionV relativeFrom="page"><wp:posOffset>0</wp:posOffset></wp:positionV><wp:extent cx="${cx}" cy="${cy}"/><wp:effectExtent l="0" t="0" r="0" b="0"/><wp:wrapNone/><wp:docPr id="901" name="entete901"/>${pic("rIdImg", cx, cy, 901)}</wp:anchor></w:drawing></w:r></w:p></w:hdr>` });
    mTop = Math.round(pageH * 0.145); mBot = Math.round(pageH * 0.125);
  } else if (LH) {
    if (LH.header) { const maxH = land ? 1320 : 1900; parts.push({ kind: "header", im: LH.header, xml: `<w:hdr ${NS}>${inline("rIdImg", LH.header, tw, maxH, 902)}</w:hdr>` }); mTop = Math.min(maxH, Math.round(tw * LH.header.h / LH.header.w)) + 300 + 200; }
    if (LH.footer) { const maxH = land ? 600 : 800; parts.push({ kind: "footer", im: LH.footer, xml: `<w:ftr ${NS}>${inline("rIdImg", LH.footer, tw, maxH, 903)}</w:ftr>` }); mBot = Math.min(maxH, Math.round(tw * LH.footer.h / LH.footer.w)) + 200 + 200; }
  }
  const rels = parts.map((p, i) => Object.assign(p, { rid: "rIdHF" + (i + 1), file: p.kind + (i + 1) + ".xml", media: "lh" + (i + 1) + "." + (p.im.ext === "png" ? "png" : "jpeg") }));
  hdrRef = rels.map(p => `<w:${p.kind}Reference w:type="default" r:id="${p.rid}"/>`).join("");
  const bodyHead = LH ? "" : p(spec.company || "", true, "center", 24) + p("", false);
  const body2 = body.replace(p(spec.company || "", true, "center", 24) + p("", false), bodyHead);
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><w:body>${body2}<w:sectPr>${hdrRef}<w:pgSz w:w="${pageW}" w:h="${pageH}"${land ? ' w:orient="landscape"' : ""}/><w:pgMar w:top="${mTop}" w:right="${mar}" w:bottom="${mBot}" w:left="${mar}" w:header="300" w:footer="200" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const zip = new PizZip();
  zip.file("[Content_Types].xml", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="jpeg" ContentType="image/jpeg"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>${rels.map(p => `<Override PartName="/word/${p.file}" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.${p.kind}+xml"/>`).join("")}</Types>`);
  zip.file("_rels/.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`);
  zip.file("word/document.xml", documentXml);
  if (rels.length) {
    zip.file("word/_rels/document.xml.rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.map(p => `<Relationship Id="${p.rid}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/${p.kind}" Target="${p.file}"/>`).join("")}</Relationships>`);
    for (const p of rels) {
      zip.file("word/" + p.file, '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' + p.xml);
      zip.file("word/_rels/" + p.file + ".rels", `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/${p.media}"/></Relationships>`);
      zip.file("word/media/" + p.media, p.im.buf);
    }
  }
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
  const LH = letterhead(Object.assign({}, spec, { orientation: "landscape" })); // Excel : toujours les bandes
  const totalPx = spec.colW.reduce((a, w) => a + Math.max(3, w * 1.1) * 7, 0);
  const placeBand = (im, row, maxH) => { let w = Math.min(totalPx, im.w * maxH / im.h); const h = w * im.h / im.w; const id = wb.addImage({ buffer: im.buf, extension: im.ext });
    ws.getRow(row).height = h * 0.75 + 4; ws.addImage(id, { tl: { col: Math.max(0, (totalPx - w) / 2 / (totalPx / ncols)), row: row - 1 }, ext: { width: w, height: h } }); };
  if (LH && LH.header) { placeBand(LH.header, r, land ? 110 : 120); r += 2; }
  else if (spec.logo) { try { const m = String(spec.logo).match(/^data:image\/(png|jpeg);base64,(.*)$/); if (m) { const imgId = wb.addImage({ base64: m[2], extension: m[1] }); ws.addImage(imgId, { tl: { col: 0, row: 0 }, ext: { width: 90, height: 45 } }); } } catch (e) {} }
  if (!(LH && LH.header)) { ws.mergeCells(r, 1, r, ncols); Object.assign(ws.getCell(r, 1), { value: spec.company || "" }); } if (!(LH && LH.header)) { ws.getCell(r, 1).font = { bold: true, size: 13 }; ws.getCell(r, 1).alignment = { horizontal: "center" }; ws.getRow(r).height = 36; r += 2; }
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
  if (LH && LH.footer) placeBand(LH.footer, r + 3, 50);
  ws.pageSetup.printTitlesRow = `${r0}:${r0 + spec.head.length - 1}`;
  return wb.xlsx.writeBuffer().then((b) => Buffer.from(b));
}

async function render(spec, format) {
  if (format === "pdf") return { buf: await toPdf(spec), mime: "application/pdf", ext: "pdf" };
  if (format === "docx") return { buf: await toDocx(spec), mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", ext: "docx" };
  if (format === "xlsx") return { buf: await toXlsx(spec), mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", ext: "xlsx" };
  throw new Error("Format inconnu");
}
/* Modèle Excel de saisie du pointage d'une période : une feuille « Mode d'emploi », puis une feuille par semaine
 * (salariés, dates et jours fériés déjà en place), dans la disposition que lit l'import (jour = 3 colonnes In / Out / t).
 * t = { company, periodLabel, weeks: [{ n, title, days: [{ date, label, holiday, sunday } | null] }],
 *       employees: [{ n, matricule, name }], codes: [[code, libellé]], rules: [texte] } */
async function templateXlsx(t) {
  const ExcelJS = require("exceljs");
  const wb = new ExcelJS.Workbook(); wb.creator = t.company;
  const thin = { style: "thin", color: { argb: "FF9CA3AF" } }, border = { top: thin, left: thin, bottom: thin, right: thin };
  const fill = (argb) => ({ type: "pattern", pattern: "solid", fgColor: { argb } });
  // Mode d'emploi (aucune date au format JJ/MM/AAAA ici : l'import ignore cette feuille)
  const h = wb.addWorksheet("Mode d'emploi");
  h.getColumn(1).width = 16; h.getColumn(2).width = 100;
  const line = (a, b, bold) => { const r = h.addRow([a, b]); r.font = { bold: !!bold }; r.alignment = { wrapText: true, vertical: "top" }; return r; };
  line(`MODÈLE DE POINTAGE — ${t.company}`, t.periodLabel, true).font = { bold: true, size: 13 };
  h.addRow([]);
  line("Étapes", "", true);
  ["1. Remplissez une feuille par semaine (onglets en bas). Ne modifiez pas les lignes d'en-tête, les noms ni les matricules.",
   "2. Pour chaque jour : heure d'entrée dans « In », heure de sortie dans « Out » (ex. 08H, 8h30, 17:00). Sortie avant l'entrée = le lendemain (ex. 18H → 06H).",
   "3. Un jour non travaillé : le code dans « In » (R, AB, C, MJ, M, P, SD). La colonne « t » est calculée par l'application : laissez-la vide.",
   "4. Les jours fériés sont signalés en bleu dans l'en-tête : laissez-les vides s'ils ne sont pas travaillés (payés 8 h du lundi au vendredi).",
   "5. Dans l'application : RH → Pointage → « Importer un fichier Excel ». Un aperçu s'affiche avant l'enregistrement ; les cases vides ne modifient rien."]
    .forEach(x => line("", x));
  h.addRow([]); line("Codes", "", true);
  t.codes.forEach(([c, l]) => line(c, l));
  h.addRow([]); line("Règles", "", true);
  t.rules.forEach(x => line("", x));
  // Une feuille par semaine
  for (const w of t.weeks) {
    const ws = wb.addWorksheet("Semaine " + w.n, { views: [{ state: "frozen", xSplit: 3, ySplit: 3 }] });
    const nCols = 3 + 3 * w.days.length + 1;
    ws.getColumn(1).width = 5; ws.getColumn(2).width = 12; ws.getColumn(3).width = 28;
    for (let c = 4; c < nCols; c++) ws.getColumn(c).width = (c - 4) % 3 === 2 ? 5 : 7;
    ws.getColumn(nCols).width = 9;
    ws.mergeCells(1, 1, 1, nCols); const tc = ws.getCell(1, 1); tc.value = w.title; tc.font = { bold: true, size: 12 }; tc.alignment = { horizontal: "center" };
    ws.getRow(2).height = 32;
    const hd = (r, c, v, f) => { const x = ws.getCell(r, c); x.value = v; x.font = { bold: true, size: 9 }; x.alignment = { horizontal: "center", vertical: "middle", wrapText: true }; x.border = border; x.fill = fill(f || "FFE5E7EB"); };
    hd(2, 1, "N°"); hd(2, 2, "Matricule"); hd(2, 3, "Nom du personnel"); ws.mergeCells(2, 1, 3, 1); ws.mergeCells(2, 2, 3, 2); ws.mergeCells(2, 3, 3, 3);
    w.days.forEach((d, i) => {
      const c = 4 + 3 * i; const col = !d ? "FFF3F4F6" : d.holiday ? "FFDBEAFE" : d.sunday ? "FFFEF3C7" : "FFE5E7EB";
      ws.mergeCells(2, c, 2, c + 2); hd(2, c, d ? d.label : "hors période", col);
      ["In", "Out", "t"].forEach((x, k) => hd(3, c + k, x, col));
    });
    hd(2, nCols, "Total"); ws.mergeCells(2, nCols, 3, nCols);
    t.employees.forEach((e, r) => {
      const row = ws.getRow(4 + r); row.getCell(1).value = e.n; row.getCell(2).value = e.matricule || ""; row.getCell(3).value = e.name;
      for (let c = 1; c <= nCols; c++) { const x = row.getCell(c); x.border = border; x.font = { size: 10 };
        if (c > 3 && c < nCols) { const i = Math.floor((c - 4) / 3), k = (c - 4) % 3, d = w.days[i];
          x.alignment = { horizontal: "center" };
          if (!d || k === 2) x.fill = fill("FFF3F4F6"); else if (d.holiday) x.fill = fill("FFEFF6FF"); else if (d.sunday) x.fill = fill("FFFFFBEB");
          if (k < 2 && d) x.numFmt = "@"; } }   // texte : « 08H » reste tel quel
      row.getCell(nCols).fill = fill("FFF3F4F6");
    });
    const lr = ws.addRow([]); const l2 = ws.addRow(["", "", "Codes : " + t.codes.map(([c, l]) => c + " = " + l).join("   ·   ")]); l2.getCell(3).font = { italic: true, size: 9 };
    ws.pageSetup = { orientation: "landscape", paperSize: 9, fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

module.exports = { render, layoutHead, templateXlsx };
