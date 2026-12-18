/* Jours fériés du Cameroun (loi n° 73/5 du 7 décembre 1973 modifiée).
 *  - Dates fixes : 1er janvier, 11 février (Fête de la Jeunesse), 1er mai (Fête du Travail),
 *    20 mai (Fête nationale), 15 août (Assomption), 25 décembre (Noël).
 *  - Fêtes chrétiennes mobiles : Vendredi saint, Ascension (calculées depuis Pâques).
 *  - Fêtes musulmanes : Aïd el-Fitr (Djoulde Soumae) et Aïd el-Adha (Tabaski). Leur date est fixée chaque
 *    année par le gouvernement selon l'observation de la lune : les dates ci-dessous sont les dates PRÉVUES,
 *    à confirmer (la société peut les corriger dans l'écran « Jours fériés » du pointage).
 */
const FIXED = [["01-01", "Jour de l'an"], ["02-11", "Fête de la Jeunesse"], ["05-01", "Fête du Travail"],
  ["05-20", "Fête nationale"], ["08-15", "Assomption"], ["12-25", "Noël"]];
// Dates prévues des fêtes musulmanes (à confirmer par décret chaque année).
const ISLAMIC = {
  2025: [["03-30", "Aïd el-Fitr (Djoulde Soumae)"], ["06-06", "Aïd el-Adha (Tabaski)"]],
  2026: [["03-20", "Aïd el-Fitr (Djoulde Soumae)"], ["05-27", "Aïd el-Adha (Tabaski)"]],
  2027: [["03-10", "Aïd el-Fitr (Djoulde Soumae)"], ["05-17", "Aïd el-Adha (Tabaski)"]],
  2028: [["02-27", "Aïd el-Fitr (Djoulde Soumae)"], ["05-05", "Aïd el-Adha (Tabaski)"]],
};
const pad = (n) => String(n).padStart(2, "0");
const iso = (d) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
/** Dimanche de Pâques (calendrier grégorien, algorithme anonyme de Meeus/Jones/Butcher). */
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25),
    g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4,
    l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451),
    month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return new Date(Date.UTC(y, month - 1, day));
}
const plus = (d, n) => { const x = new Date(d); x.setUTCDate(x.getUTCDate() + n); return x; };
/** Jours fériés légaux d'une année : [{ date, label, tentative? }] triés. */
function legalHolidays(y) {
  const out = FIXED.map(([md, label]) => ({ date: `${y}-${md}`, label }));
  const e = easter(y);
  out.push({ date: iso(plus(e, -2)), label: "Vendredi saint" }, { date: iso(plus(e, 39)), label: "Ascension" });
  for (const [md, label] of (ISLAMIC[y] || [])) out.push({ date: `${y}-${md}`, label, tentative: true });
  return out.sort((a, b) => a.date.localeCompare(b.date));
}
/** Jours fériés entre deux dates incluses, avec les corrections de la société :
 *  overrides = { added: [{date,label}], removed: ["AAAA-MM-JJ"] }. */
function holidaysBetween(start, end, overrides) {
  const ov = overrides || {}; const removed = new Set(ov.removed || []);
  const y0 = Number(start.slice(0, 4)), y1 = Number(end.slice(0, 4));
  let all = []; for (let y = y0; y <= y1; y++) all = all.concat(legalHolidays(y));
  for (const a of (ov.added || [])) if (a && a.date) all.push({ date: a.date, label: a.label || "Jour férié", added: true });
  const seen = new Map();
  for (const h of all) if (h.date >= start && h.date <= end && !removed.has(h.date) && !seen.has(h.date)) seen.set(h.date, h);
  return [...seen.values()].sort((a, b) => a.date.localeCompare(b.date));
}
module.exports = { legalHolidays, holidaysBetween, easter, ISLAMIC };
