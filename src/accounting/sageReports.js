"use strict";
/*
 * États comptables présentés comme Sage 100 (balance, balance des tiers,
 * grand-livre des comptes, grand-livre des tiers). Un seul modèle sert à
 * l'écran, au PDF et à l'Excel, pour que les trois donnent les mêmes chiffres.
 *
 * Règles reprises de Sage (vérifiées sur les états 2024 de Cible RH) :
 *  - les écritures du journal des à-nouveaux (AN) vont dans « Mouvements au
 *    <veille du début> », même datées du 1er jour de l'exercice ;
 *  - un sous-total est imprimé pour chaque compte de regroupement présent dans
 *    le plan (10, 101, 4432…) et pour chaque classe ;
 *  - les montants négatifs (contre-passations) gardent leur signe ;
 *  - un tiers est client ou fournisseur selon sa fiche, pas selon le compte
 *    mouvementé (un client douteux en 416 reste un client).
 */
const R = (n) => Math.round(Number(n) || 0);
const OHADA_CL = { 1: "Comptes de ressources durables", 2: "Comptes d'actif immobilisé", 3: "Comptes de stocks", 4: "Comptes de tiers", 5: "Comptes de trésorerie", 6: "Comptes de charges", 7: "Comptes de produits", 8: "Autres charges et produits (H.A.O.)", 9: "Comptes analytiques" };
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function kindOf(t, account) {
  const k = t && t.kind;
  if (k === "client" || k === "fournisseur" || k === "salarie") return k;
  const a = String(account || "");
  if (a.startsWith("40")) return "fournisseur";
  if (a.startsWith("41")) return "client";
  if (a.startsWith("42")) return "salarie";
  return "autre";
}

function anCodes(journals) {
  const s = new Set(["AN"]);
  for (const j of journals || []) if (j && j.type === "anouveaux" && j.code) s.add(String(j.code).toUpperCase());
  return s;
}

function prevDay(iso) { const d = new Date(iso + "T00:00:00Z"); d.setUTCDate(d.getUTCDate() - 1); return d.toISOString().slice(0, 10); }

// Période : Du/Au, sinon mois, sinon exercice courant.
function periodOf(q, exercises) {
  let start = q.from || "", end = q.to || "";
  if (!start && !end && q.period) {
    start = q.period + "-01";
    const d = new Date(start + "T00:00:00Z");
    end = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).toISOString().slice(0, 10);
  }
  if (!start) {
    const ex = (exercises || []).find((e) => e.current) || (exercises || [])[0];
    if (ex) { start = ex.start || ""; if (!end && !q.to) end = ex.end || ""; }
  }
  return { start, end, prevYE: start ? prevDay(start) : "" };
}

// Parcourt les lignes retenues par les filtres et dit où elles tombent : ouverture, période ou hors état.
function eachLine(entries, q, P, an, fn) {
  const onlyVal = q.all !== "1";
  const cFrom = String(q.compteFrom || "").trim(), cTo = String(q.compteTo || "").trim();
  const jFrom = String(q.journalFrom || "").trim().toUpperCase(), jTo = String(q.journalTo || "").trim().toUpperCase();
  for (const e of entries) {
    if (onlyVal && e.status === "draft") continue;
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue;
    if (jTo && jc > jTo) continue;
    const d = e.date || "";
    if (P.end && d > P.end) continue;
    const where = (P.start && d < P.start) || an.has(jc) ? "open" : "mov";
    for (const l of e.lines || []) {
      const acc = String(l.account || "");
      if (cFrom && acc < cFrom) continue;
      if (cTo && acc > cTo + "￿") continue;
      fn(e, l, where, jc);
    }
  }
}

const zero = () => ({ oD: 0, oC: 0, mD: 0, mC: 0 });
const add = (t, a) => { t.oD += a.oD; t.oC += a.oC; t.mD += a.mD; t.mC += a.mC; };
function vals(t) {
  const net = t.oD + t.mD - (t.oC + t.mC);
  return { oD: R(t.oD), oC: R(t.oC), mD: R(t.mD), mC: R(t.mC), sD: net > 0 ? R(net) : 0, sC: net < 0 ? R(-net) : 0 };
}
const nonZero = (a) => R(a.oD) || R(a.oC) || R(a.mD) || R(a.mC);

// Comptes de regroupement d'un compte, du plus court au plus long : la classe, puis ceux du plan.
function ancestorsFn(lbl) {
  const nums = new Set(Object.keys(lbl));
  const has2 = [...nums].some((n) => n.length === 2);
  return (acc) => {
    const out = [];
    for (let n = 1; n < acc.length; n++) {
      const p = acc.slice(0, n);
      if (n === 1 || nums.has(p) || (n === 2 && !has2)) out.push(p);
    }
    return out;
  };
}
const groupLabel = (lbl, p) => lbl[p] || (p.length === 1 ? OHADA_CL[Number(p)] || "" : "");

/* Balance des comptes : lignes détail, sous-totaux, totaux bilan / gestion / balance. */
function balance({ entries, accounts, journals, exercises, q }) {
  const P = periodOf(q, exercises), an = anCodes(journals);
  const lbl = {}; for (const a of accounts || []) lbl[String(a.number)] = a.label || "";
  const acc = {};
  eachLine(entries, q, P, an, (e, l, where) => {
    const k = String(l.account || ""); if (!k) return;
    const a = acc[k] || (acc[k] = Object.assign({ account: k, label: lbl[k] || "" }, zero()));
    if (where === "open") { a.oD += Number(l.debit) || 0; a.oC += Number(l.credit) || 0; }
    else { a.mD += Number(l.debit) || 0; a.mC += Number(l.credit) || 0; }
  });
  const list = Object.values(acc).filter(nonZero).sort((x, y) => cmp(x.account, y.account));
  const anc = ancestorsFn(lbl);
  const rows = [], stack = [], bilan = zero(), gestion = zero();
  const close = (g) => rows.push(Object.assign({ type: "sub", level: g.key.length, account: g.key, label: groupLabel(lbl, g.key) }, vals(g.t)));
  for (const a of list) {
    const A = anc(a.account);
    while (stack.length && !A.includes(stack[stack.length - 1].key)) close(stack.pop());
    for (const p of A) if (!stack.some((s) => s.key === p)) stack.push({ key: p, t: zero() });
    rows.push(Object.assign({ type: "detail", account: a.account, label: a.label }, vals(a)));
    for (const s of stack) add(s.t, a);
    const c = Number(a.account.charAt(0));
    if (c >= 1 && c <= 5) add(bilan, a); else if (c >= 6 && c <= 8) add(gestion, a);
  }
  while (stack.length) close(stack.pop());
  const all = zero(); add(all, bilan); add(all, gestion);
  const totals = [
    Object.assign({ type: "total", label: "Totaux comptes de bilan" }, vals(bilan)),
    Object.assign({ type: "total", label: "Totaux comptes de gestion" }, vals(gestion)),
    Object.assign({ type: "total", label: "Totaux de la balance" }, vals(all)),
  ];
  return { period: P, rows, totals, count: list.length };
}

/* Balance des tiers (Sage « Balance des Tiers ») : une ligne par tiers, 6 colonnes. */
function tiersBalance({ entries, tiers, journals, exercises, q }) {
  const P = periodOf(q, exercises), an = anCodes(journals);
  const ref = {}; for (const t of tiers || []) ref[String(t.code)] = t;
  const kind = q.kind || "all";
  const acc = {};
  eachLine(entries, q, P, an, (e, l, where) => {
    const tp = String(l.thirdParty || ""); if (!tp) return;
    const a = acc[tp] || (acc[tp] = Object.assign({ code: tp, label: (ref[tp] || {}).name || "", kind: kindOf(ref[tp], l.account) }, zero()));
    if (where === "open") { a.oD += Number(l.debit) || 0; a.oC += Number(l.credit) || 0; }
    else { a.mD += Number(l.debit) || 0; a.mC += Number(l.credit) || 0; }
  });
  const list = Object.values(acc).filter((a) => nonZero(a) && (kind === "all" || a.kind === kind)).sort((x, y) => cmp(x.code, y.code));
  const tot = zero(); list.forEach((a) => add(tot, a));
  return {
    period: P,
    rows: list.map((a) => Object.assign({ type: "detail", account: a.code, label: a.label, kind: a.kind }, vals(a))),
    totals: [Object.assign({ type: "total", label: "Total général" }, vals(tot))],
    count: list.length,
  };
}

// Lignes d'un grand-livre (comptes ou tiers), groupées par clé, avec report à nouveau et solde progressif signé.
function _ledgerGroups(entries, q, P, keyOf) {
  const onlyVal = q.all !== "1";
  const jFrom = String(q.journalFrom || "").trim().toUpperCase(), jTo = String(q.journalTo || "").trim().toUpperCase();
  const cFrom = String(q.compteFrom || "").trim(), cTo = String(q.compteTo || "").trim();
  const groups = {};
  for (const e of entries) {
    if (onlyVal && e.status === "draft") continue;
    const jc = String(e.journalCode || "").toUpperCase();
    if (jFrom && jc < jFrom) continue;
    if (jTo && jc > jTo) continue;
    const d = e.date || "";
    if (P.end && d > P.end) continue;
    for (const l of e.lines || []) {
      const acc = String(l.account || "");
      if (cFrom && acc < cFrom) continue;
      if (cTo && acc > cTo + "￿") continue;
      const k = keyOf(l); if (!k) continue;
      const g = groups[k] || (groups[k] = { key: k, opening: 0, lines: [] });
      const dd = Number(l.debit) || 0, cc = Number(l.credit) || 0;
      if (P.start && d < P.start) { g.opening += dd - cc; continue; }
      g.lines.push({ date: d, journal: e.journalCode || "", piece: e.pieceNo || "", account: acc, label: l.label || e.label || "", lettre: l.lettre || "", dueDate: l.dueDate || "", debit: R(dd), credit: R(cc) });
    }
  }
  for (const g of Object.values(groups)) {
    g.lines.sort((a, b) => cmp(a.date, b.date)); // tri stable : l'ordre de saisie est gardé dans une même journée
    g.opening = R(g.opening);
    let s = g.opening, td = g.opening > 0 ? g.opening : 0, tc = g.opening < 0 ? -g.opening : 0;
    for (const r of g.lines) { s += r.debit - r.credit; r.solde = s; td += r.debit; tc += r.credit; }
    g.debit = td; g.credit = tc; g.solde = s;
  }
  return groups;
}

/* Grand-livre des comptes (complet ou un compte) avec « Total compte » par compte et par regroupement. */
function ledger({ entries, accounts, exercises, q }) {
  const P = periodOf(q, exercises);
  const lbl = {}; for (const a of accounts || []) lbl[String(a.number)] = a.label || "";
  const only = q.account ? String(q.account) : "";
  const groups = _ledgerGroups(entries, q, P, (l) => { const a = String(l.account || ""); return only && a !== only ? "" : a; });
  const list = Object.values(groups).filter((g) => g.lines.length || g.opening).sort((x, y) => cmp(x.key, y.key));
  const anc = ancestorsFn(lbl);
  const rows = [], stack = [];
  let TD = 0, TC = 0;
  const close = (g) => rows.push({ type: "sub", account: g.key, label: "Total compte " + g.key, debit: g.d, credit: g.c, solde: g.d - g.c });
  for (const g of list) {
    const A = only ? [] : anc(g.key);
    while (stack.length && !A.includes(stack[stack.length - 1].key)) close(stack.pop());
    for (const p of A) if (!stack.some((s) => s.key === p)) stack.push({ key: p, d: 0, c: 0 });
    rows.push({ type: "head", account: g.key, label: lbl[g.key] || "" });
    if (g.opening) rows.push({ type: "line", date: P.start, journal: "", piece: "", label: "Report à nouveau", lettre: "", debit: g.opening > 0 ? g.opening : 0, credit: g.opening < 0 ? -g.opening : 0, solde: g.opening });
    for (const r of g.lines) rows.push(Object.assign({ type: "line" }, r));
    rows.push({ type: "total", account: g.key, label: "Total compte " + g.key, debit: g.debit, credit: g.credit, solde: g.solde });
    for (const s of stack) { s.d += g.debit; s.c += g.credit; }
    TD += g.debit; TC += g.credit;
  }
  while (stack.length) close(stack.pop());
  return { period: P, rows, totals: { debit: TD, credit: TC, solde: TD - TC }, count: list.length, account: only, label: only ? lbl[only] || "" : "" };
}

/* Grand-livre des tiers (Sage « Grand-livre des tiers ») : un bloc par tiers, « Total du tiers ». */
function tiersLedger({ entries, tiers, exercises, q }) {
  const P = periodOf(q, exercises);
  const ref = {}; for (const t of tiers || []) ref[String(t.code)] = t;
  const kind = q.kind || "all";
  const firstAcc = {};
  const groups = _ledgerGroups(entries, q, P, (l) => { const tp = String(l.thirdParty || ""); if (tp && !firstAcc[tp]) firstAcc[tp] = String(l.account || ""); return tp; });
  const list = Object.values(groups)
    .map((g) => Object.assign(g, { code: g.key, name: (ref[g.key] || {}).name || "", kind: kindOf(ref[g.key], firstAcc[g.key]) }))
    .filter((g) => (g.lines.length || g.opening) && (kind === "all" || g.kind === kind))
    .sort((x, y) => cmp(x.code, y.code));
  let TD = 0, TC = 0; list.forEach((g) => { TD += g.debit; TC += g.credit; });
  return { period: P, groups: list, totals: { debit: TD, credit: TC, solde: TD - TC }, count: list.length };
}

module.exports = { balance, tiersBalance, ledger, tiersLedger, kindOf, anCodes, periodOf, OHADA_CL };
