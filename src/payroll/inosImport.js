/* Pointage INOS : lecture d'un classeur Excel de feuilles de temps (une semaine par feuille ou plusieurs).
 *
 * Disposition attendue = celle des feuilles du client (et de notre export Excel) :
 *   - une ligne d'en-tête portant les jours « LUNDI 26/10/2026 », « MARDI 27/10/2026 »… (ou une simple date) ;
 *     chaque jour occupe 3 colonnes à partir de sa date : In, Out, t (la colonne t est ignorée et recalculée) ;
 *   - une ligne par salarié, reconnu par son nom (« ABANG EYONG ») ou son matricule ;
 *   - In/Out : « 08H », « 8h30 », « 08:00 », une heure Excel, ou un code du jour (R, AB, C, M, P, SD).
 * Rien n'est écrit ici : on renvoie la liste des cellules et les anomalies, l'appelant décide.
 */
const XLSX = require("xlsx");
const { CODES, parseTime, fmtTime } = require("./inosHours");

const norm = (s) => String(s == null ? "" : s).normalize("NFD").replace(/[̀-ͯ]/g, "").toUpperCase().replace(/[^A-Z0-9]+/g, " ").trim();
const DATE_RE = /(\d{1,2})\s*[\/.-]\s*(\d{1,2})\s*[\/.-]\s*(\d{4})/;

/** Valeur de cellule → { code } | { time } | null */
function cellValue(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") {                       // heure Excel (fraction de jour), ou 8 / 17 tapés comme nombres
    if (v >= 0 && v < 1) { const m = Math.round(v * 1440) % 1440; return { time: fmtTime(m) }; }
    if (v >= 1 && v <= 24 && Number.isInteger(v)) return { time: fmtTime((v % 24) * 60) };
    return { bad: String(v) };
  }
  if (v instanceof Date) return { time: fmtTime(v.getHours() * 60 + v.getMinutes()) };
  const s = String(v).trim().toUpperCase();
  if (!s) return null;
  if (CODES[s]) return { code: s };
  const m = parseTime(s);
  return m == null ? { bad: s } : { time: fmtTime(m) };
}
function toIso(v) {
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, "0")}-${String(v.getDate()).padStart(2, "0")}`;
  const m = String(v == null ? "" : v).match(DATE_RE);
  return m ? `${m[3]}-${m[2].padStart(2, "0")}-${m[1].padStart(2, "0")}` : null;
}

/**
 * @param buf        contenu du fichier .xlsx/.xls
 * @param employees  [{ id, name, matricule }]  (nom « NOM Prénom »)
 * @param inPeriod   (isoDate) => bool
 */
function parseTimesheetWorkbook(buf, employees, inPeriod) {
  const wb = XLSX.read(buf, { type: "buffer", cellDates: true });
  const byName = new Map(), byMat = new Map();
  for (const e of employees) { byName.set(norm(e.name), e); if (e.matricule) byMat.set(norm(e.matricule), e); }
  const findEmp = (row) => {
    for (const v of row) { const n = norm(v); if (!n) continue; if (byMat.has(n)) return byMat.get(n); if (byName.has(n)) return byName.get(n); }
    // repli : tous les mots du nom présents dans une cellule (ordre libre)
    for (const v of row) { const n = norm(v); if (n.length < 3 || /^\d+$/.test(n)) continue; const words = new Set(n.split(" "));
      const hit = employees.filter(e => { const w = norm(e.name).split(" "); return w.length && w.every(x => words.has(x)) && words.size === w.length; });
      if (hit.length === 1) return hit[0]; }
    return null;
  };
  const cells = [], unknown = new Set(), outside = new Set(), bad = [], sheets = [];
  for (const name of wb.SheetNames) {
    const rows = XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: true, defval: "" });
    let cols = null, found = 0;                       // cols : [{ c, date }]
    for (let r = 0; r < rows.length; r++) {
      const row = rows[r] || [];
      const dates = []; row.forEach((v, c) => { const d = toIso(v); if (d) dates.push({ c, date: d }); });
      if (dates.length >= 2 || (dates.length === 1 && row.filter(x => x !== "").length <= 8 && /LUNDI|MARDI|MERCREDI|JEUDI|VENDREDI|SAMEDI|DIMANCHE/i.test(row.join(" ")))) {
        // ligne de jours (ignore une ligne de titre « du 26/10/2026 au 01/11/2026 » : 2 dates dans une même cellule ou trop éloignées)
        if (dates.length >= 2 && dates.every((d, i) => i === 0 || d.c - dates[i - 1].c >= 2)) { cols = dates; continue; }
        if (dates.length === 1 && !cols) { cols = dates; continue; }
      }
      if (!cols) continue;
      const emp = findEmp(row.slice(0, cols[0].c));
      if (!emp) { if (!cols.some(({ c }) => { const v = cellValue(row[c]); return v && !v.bad; })) continue; /* ligne sans heures ni code (légende, signatures) */ const label = row.slice(0, cols[0].c).map(x => String(x).trim()).filter(x => x && !/^\d+$/.test(x)).join(" "); if (label && /[A-Z]{2}/i.test(label) && !/^(N|NOM|IN|OUT|T|TOTAL|SIGNATURE)\b/i.test(norm(label))) unknown.add(label); continue; }
      found++;
      for (const { c, date } of cols) {
        const vi = cellValue(row[c]), vo = cellValue(row[c + 1]);
        if (!vi && !vo) continue;
        if (!inPeriod(date)) { outside.add(date); continue; }
        if ((vi && vi.bad) || (vo && vo.bad)) { bad.push(`${emp.name} ${date} : « ${(vi && vi.bad) || (vo && vo.bad)} » illisible`); continue; }
        const code = (vi && vi.code) || (vo && vo.code);
        if (code) cells.push({ employeeId: emp.id, date, code });
        else cells.push({ employeeId: emp.id, date, in: vi ? vi.time : "", out: vo ? vo.time : "" });
      }
    }
    sheets.push({ name, employees: found, days: cols ? cols.length : 0 });
  }
  return { cells, unknown: [...unknown], outside: [...outside].sort(), bad, sheets };
}

module.exports = { parseTimesheetWorkbook, cellValue, norm };
