/**
 * Dev data store (JSON file, atomic writes). Repository-style API so it can be
 * swapped for Prisma/PostgreSQL in M7 without touching routes/services.
 */
const fs = require("fs");
const path = require("path");
const DIR = path.join(require("./paths").DATA_DIR);
const FILE = path.join(DIR, "db.json");
fs.mkdirSync(DIR, { recursive: true });
fs.mkdirSync(path.join(require("./paths").UPLOADS_DIR), { recursive: true });

let db = { tenants: [], users: [], portfolios: [], docTypes: [], employees: [], files: [], documents: [], notifications: [], audit: [], seq: 1 };
if (fs.existsSync(FILE)) db = JSON.parse(fs.readFileSync(FILE, "utf8"));
for (const k of ["tenants","users","portfolios","docTypes","employees","files","documents","notifications","audit","templates","referentials","decisions","contractTypes","salaryElements","salaryGrid","fichesPoste","rawTemplates","conventions","careerPlans","careerPaths","okrs","evaluations360","checkins","interviews","successionPlans","payrollConfig","payRubriques","payConstantes","payAvantagesNature","bulletinModels","payRuns","payslips","payElements","payCumuls","payLoans","billingContracts","billingComponents","billingSheets","billingAnnexeTemplates","billingInvoiceModels","billingInvoices","billingLineFields","acctAccounts","acctJournals","acctTaxes","acctThirdParties","acctEntries","acctExercises","acctBudgets","acctBankLines","acctBankMatches","acctRubriqueMap","stockProducts","stockCategories","stockUnits","stockSuppliers","stockContacts","stockBrands","stockWarranties","stockPriceGroups","stockVariations","stockPOs","stockPurchases","stockReturns","stockSOs","stockSales","stockQuotes","stockSalesReturns","stockLocations","stockTransfers","stockExpenseCats","stockExpenses","stockPaymentAccounts","stockMovements","smqAxes","smqProcesses","smqIndicators","smqMeasures","smqDocTypes","smqDocuments","smqDocRevisions","smqStakeholders","smqScope","smqClauses","smqPolicy","smqImprovements","smqEvents","smqConfig","smqAudits","smqAuditItems","smqRisks","smqSatisfaction","smqClaims","smqCompetences","smqSupplierEvals","smqEquipment","smqReviews","smqConformity","smqTdb","smqTdbData","stockNotifTemplates","dmMessages","fichesPrix","epiIssues","smqVeille","smqHabilitations","smqEvalForms","smqEvalResponses","gaModels","loginSessions","payElementSheets","payAcomptes","empAccounts","empSessions","sites","siteAssignments","attendance","empDevices","leaveRequests","bordereauFields","storageBackends","backupSchedules","backups","fileSyncState","syncSettings","billingConfig","terminals","permissionTypes","supervisions"])
  if (!db[k]) db[k] = [];

/* Storage backend: SQL Server when MSSQL_CONNECTION / MSSQL_CONFIG_FILE is set, PostgreSQL when
 * DATABASE_URL is set, JSON file otherwise (dev, version Windows par défaut). */
const USE_MSSQL = !!(process.env.MSSQL_CONNECTION || process.env.MSSQL_CONFIG_FILE);
const USE_PG = !USE_MSSQL && !!process.env.DATABASE_URL;
const BACKEND = USE_MSSQL ? "mssql" : USE_PG ? "postgres" : "json";
const BACKEND_LABEL = { mssql: "SQL Server", postgres: "PostgreSQL", json: "fichier JSON" }[BACKEND];
let pg = null, saveQueue = Promise.resolve(), pendingSave = null;

function save() {
  if (USE_PG || USE_MSSQL) {
    // Serialise writes; failures are logged and surfaced by the health endpoint.
    // Each run writes the whole in-memory state, so saves requested while one is
    // still waiting in the queue are redundant: they share that queued run instead
    // of each adding a full rewrite (bursts of mutations used to back up for minutes).
    if (pendingSave) return pendingSave;
    pendingSave = saveQueue = saveQueue.then(() => { pendingSave = null; return pg.save(db); }).catch(e => {
      console.error(`[store] ${BACKEND_LABEL} write failed:`, e.message);
      module.exports.lastError = e.message;
    });
    return pendingSave;
  }
  const tmp = FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db, null, 1));
  fs.renameSync(tmp, FILE);
}

/** Called once at boot when using PostgreSQL or SQL Server. */
async function initStorage() {
  if (BACKEND === "json") return { backend: "json", file: FILE };
  if (USE_MSSQL && process.env.DATABASE_URL) console.warn("[store] MSSQL_CONNECTION et DATABASE_URL définis : SQL Server est utilisé, DATABASE_URL ignoré.");
  pg = require(USE_MSSQL ? "../db/mssql" : "../db/postgres");
  await pg.init();
  const n = await pg.load(db);
  for (const k of ["tenants","users","portfolios","docTypes","employees","files","documents","notifications",
    "audit","templates","referentials","decisions","contractTypes","salaryElements","salaryGrid",
    "fichesPoste","rawTemplates","conventions","careerPlans","careerPaths","okrs","evaluations360",
    "checkins","interviews","successionPlans","payrollConfig","payRubriques","payConstantes","payAvantagesNature","bulletinModels","payRuns","payslips","payElements","payCumuls","payLoans","billingContracts","billingComponents","billingSheets","billingAnnexeTemplates","billingInvoiceModels","billingInvoices","billingLineFields","acctAccounts","acctJournals","acctTaxes","acctThirdParties","acctEntries","acctExercises","acctBudgets","acctBankLines","acctBankMatches","acctRubriqueMap","stockProducts","stockCategories","stockUnits","stockSuppliers","stockContacts","stockBrands","stockWarranties","stockPriceGroups","stockVariations","stockPOs","stockPurchases","stockReturns","stockSOs","stockSales","stockQuotes","stockSalesReturns","stockLocations","stockTransfers","stockExpenseCats","stockExpenses","stockPaymentAccounts","stockMovements","smqAxes","smqProcesses","smqIndicators","smqMeasures","smqDocTypes","smqDocuments","smqDocRevisions","smqStakeholders","smqScope","smqClauses","smqPolicy","smqImprovements","smqEvents","smqConfig","smqAudits","smqAuditItems","smqRisks","smqSatisfaction","smqClaims","smqCompetences","smqSupplierEvals","smqEquipment","smqReviews","smqConformity","smqTdb","smqTdbData","stockNotifTemplates","dmMessages","fichesPrix","epiIssues","smqVeille","smqHabilitations","smqEvalForms","smqEvalResponses","gaModels","payElementSheets","payAcomptes","empAccounts","empSessions","sites","siteAssignments","attendance","empDevices","leaveRequests","bordereauFields","storageBackends","backupSchedules","backups","fileSyncState","syncSettings","billingConfig","terminals","permissionTypes","supervisions"]) if (!db[k]) db[k] = [];
  if (!db.seq) db.seq = 1;
  // Self-check de persistance : on écrit l'état courant puis on vérifie que chaque collection
  // « round-trip » bien vers PostgreSQL. Un écart est journalisé fort (tripwire anti-perte).
  try {
    await pg.save(db);
    const chk = await pg.verifyPersistence(db);
    module.exports.persistence = { ok: chk.ok, warnings: chk.warnings, checkedAt: new Date().toISOString() };
    if (chk.ok) console.log(`[store] persistance OK — ${chk.checked} collections vérifiées vers ${BACKEND_LABEL}`);
    else console.error(`[store] \u26A0 PERSISTANCE INCOMPLÈTE — ${chk.warnings.length} collection(s) NON persistée(s): ${chk.warnings.join("; ")}`);
  } catch (e) { console.error("[store] self-check persistance échoué:", e.message); module.exports.persistence = { ok: false, error: e.message }; }
  return { backend: BACKEND, rows: n };
}
/** Vérifie à la demande que toutes les collections en mémoire sont bien persistées. */
async function checkPersistence() {
  if (BACKEND === "json") return { backend: "json", ok: true, note: "Stockage fichier JSON : tout l'état est sérialisé à chaque écriture." };
  try { await pg.save(db); const chk = await pg.verifyPersistence(db); return { backend: BACKEND, ...chk }; }
  catch (e) { return { backend: BACKEND, ok: false, error: e.message }; }
}
const id = (p) => `${p}_${(db.seq++).toString(36)}${Date.now().toString(36).slice(-4)}`;

/* Multi-tenant helpers. Legacy rows without a tenantId belong to the founding tenant "t1". */
function tenantId(req) { return (req && req.user && req.user.tenantId) || "t1"; }
function mine(list, req) { const tid = tenantId(req); return (list || []).filter(x => (x.tenantId || "t1") === tid); }
function stamp(obj, req) { obj.tenantId = tenantId(req); return obj; }

/** Termine les écritures en attente et ferme la connexion (libère le verrou SQL Server). */
async function closeStorage() { try { await saveQueue; } catch (e) {} if (pg && pg.close) await pg.close(); }

module.exports = { db, save, id, initStorage, closeStorage, USE_PG, USE_MSSQL, BACKEND, BACKEND_LABEL, lastError: null, tenantId, mine, stamp , checkPersistence };
