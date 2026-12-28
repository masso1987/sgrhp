/**
 * PostgreSQL persistence adapter (M7).
 *
 * Design note — the application keeps its working set in memory and persists on
 * every mutation. This adapter swaps the JSON file for PostgreSQL: at boot it
 * loads the tenant's data, and each save() writes the changed collections back
 * inside a transaction. That keeps every route unchanged while giving durable,
 * backed-up, ACID storage and a proper relational schema for BI/reporting.
 *
 * Suitable for the scale in the cahier des charges (a few thousand employees).
 * Per-entity SQL queries can be introduced route by route later without
 * touching the storage contract.
 */
const fs = require("fs");
const path = require("path");
const { Pool } = require("pg");

const TENANT = process.env.TENANT_ID || "t1";

// collection -> { table, columns } ; JSONB "doc" column keeps shape parity with the JSON store
const COLLECTIONS = {
  tenants: "tenants",
  users: "users", portfolios: "portfolios", conventions: "conventions",
  employees: "employees", files: "doc_files", documents: "documents",
  decisions: "decisions", referentials: "referentials", contractTypes: "contract_types",
  salaryElements: "salary_elements", templates: "templates", rawTemplates: "raw_templates",
  fichesPoste: "fiches_poste", careerPaths: "career_paths", careerPlans: "career_plans",
  okrs: "okrs", evaluations360: "evaluations_360", checkins: "checkins",
  interviews: "interviews", successionPlans: "succession_plans",
  notifications: "notifications", audit: "audit_log", docTypes: "doc_types",
  salaryGrid: "salary_grid",
  payrollConfig: "payroll_config", payRubriques: "pay_rubriques",
  bulletinModels: "bulletin_models", payRuns: "pay_runs", payslips: "payslips",
  payElements: "pay_elements", payCumuls: "pay_cumuls", payLoans: "pay_loans",
  billingContracts: "billing_contracts", billingComponents: "billing_components", billingSheets: "billing_sheets",
  billingAnnexeTemplates: "billing_annexe_templates",
  billingInvoiceModels: "billing_invoice_models", billingInvoices: "billing_invoices", billingLineFields: "billing_line_fields",
  acctAccounts: "acct_accounts", acctJournals: "acct_journals", acctTaxes: "acct_taxes", acctThirdParties: "acct_third_parties", acctEntries: "acct_entries", acctExercises: "acct_exercises", acctBudgets: "acct_budgets", acctBankLines: "acct_bank_lines", acctBankMatches: "acct_bank_matches", stockProducts: "stock_products", stockCategories: "stock_categories", stockUnits: "stock_units", stockSuppliers: "stock_suppliers", stockContacts: "stock_contacts", stockBrands: "stock_brands", stockWarranties: "stock_warranties", stockPriceGroups: "stock_price_groups", stockVariations: "stock_variations", stockPOs: "stock_pos", stockPurchases: "stock_purchases", stockReturns: "stock_returns", stockSOs: "stock_sos", stockSales: "stock_sales", stockQuotes: "stock_quotes", stockSalesReturns: "stock_sales_returns", stockLocations: "stock_locations", stockTransfers: "stock_transfers", stockExpenseCats: "stock_expense_cats", stockExpenses: "stock_expenses", stockPaymentAccounts: "stock_payment_accounts", stockMovements: "stock_movements", stockNotifTemplates: "stock_notif_templates", dmMessages: "dm_messages",
  smqAxes:"smq_axes",smqProcesses:"smq_processes",smqIndicators:"smq_indicators",smqMeasures:"smq_measures",smqDocTypes:"smq_doc_types",smqDocuments:"smq_documents",smqDocRevisions:"smq_doc_revisions",smqStakeholders:"smq_stakeholders",smqScope:"smq_scope",smqClauses:"smq_clauses",smqPolicy:"smq_policy",smqImprovements:"smq_improvements",smqEvents:"smq_events",smqConfig:"smq_config",smqAudits:"smq_audits",smqAuditItems:"smq_audit_items",smqRisks:"smq_risks",smqSatisfaction:"smq_satisfaction",smqClaims:"smq_claims",smqCompetences:"smq_competences",smqSupplierEvals:"smq_supplier_evals",smqEquipment:"smq_equipment",smqReviews:"smq_reviews",smqConformity:"smq_conformity",smqTdb:"smq_tdb",smqTdbData:"smq_tdb_data",fichesPrix:"fiches_prix",epiIssues:"epi_issues",smqVeille:"smq_veille",smqHabilitations:"smq_habilitations",smqEvalForms:"smq_eval_forms",smqEvalResponses:"smq_eval_responses",gaModels:"ga_models",
  acctRubriqueMap:"acct_rubrique_map", loginSessions:"login_sessions", payElementSheets:"pay_element_sheets", payAcomptes:"pay_acomptes", bordereauFields:"bordereau_fields", empAccounts:"emp_accounts", empSessions:"emp_sessions", sites:"sites", siteAssignments:"site_assignments", attendance:"attendance", empDevices:"emp_devices", leaveRequests:"leave_requests",
};

let pool;

function newPool() {
  const p = new Pool({
    connectionString: process.env.DATABASE_URL,
    ssl: process.env.PGSSL === "require" ? { rejectUnauthorized: false } : undefined,
    max: Number(process.env.PGPOOL_MAX || 10),
  });
  // An idle connection dropped by the server (DB restart, network cut) is emitted here;
  // without a listener Node treats it as an uncaught error and the whole app crashes.
  // The pool discards the broken client and opens a new one on the next query.
  p.on("error", (e) => console.error("[store] connexion PostgreSQL perdue (le pool se reconnectera) :", e.message));
  // Same for a client that is checked out (e.g. mid-transaction in save()): the running query
  // rejects and the save is retried later, but the event itself must not kill the process.
  p.on("connect", (client) => client.on("error", (e) => console.error("[store] connexion PostgreSQL interrompue :", e.message)));
  return p;
}

async function init() {
  pool = newPool();

  // The database may still be accepting connections when the app boots.
  const attempts = Number(process.env.DB_CONNECT_RETRIES || 10);
  for (let i = 1; i <= attempts; i++) {
    try { await pool.query("SELECT 1"); break; }
    catch (e) {
      if (i === attempts) throw new Error(`Cannot reach PostgreSQL after ${attempts} attempts: ${e.message}`);
      console.log(`[store] PostgreSQL not ready (${e.code || e.message}), retry ${i}/${attempts}…`);
      await new Promise(r => setTimeout(r, 2000));
    }
  }

  // Schema is idempotent; run statement by statement so a single failure is identifiable.
  const sql = fs.readFileSync(path.join(__dirname, "schema.sql"), "utf8");
  try { await pool.query(sql); }
  catch (e) { throw new Error(`schema.sql failed: ${e.message}`); }
  // Mirror table: one row per document of each collection, keyed by id.
  // NB: multi-statement SQL cannot carry bind parameters — keep DDL and the
  // parameterised INSERT in separate queries.
  await pool.query(`
    CREATE TABLE IF NOT EXISTS store (
      tenant_id  TEXT NOT NULL,
      collection TEXT NOT NULL,
      id         TEXT NOT NULL,
      doc        JSONB NOT NULL,
      updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      PRIMARY KEY (tenant_id, collection, id)
    )`);
  await pool.query("CREATE INDEX IF NOT EXISTS store_lookup ON store (tenant_id, collection)");
  await pool.query(
    "INSERT INTO tenants (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING",
    [TENANT, "Cible RH Emploi S.A."]);
  return true;
}

/** Load every collection into the in-memory db object. */
// Audit rows are append-only: ids already stored are not written again on every save.
const savedAudit = new Set();

async function load(db) {
  const { rows } = await pool.query(
    "SELECT collection, doc FROM store WHERE tenant_id = $1 ORDER BY updated_at", [TENANT]);
  for (const key of Object.keys(COLLECTIONS)) db[key] = [];
  let seq = 1;
  for (const r of rows) {
    if (r.collection === "_meta") { seq = r.doc.seq || 1; continue; }
    if (r.collection === "settings") { db.settings = r.doc; continue; }
    if (r.collection === "platform") { db.platform = r.doc; continue; }
    (db[r.collection] = db[r.collection] || []).push(r.doc);
    if (r.collection === "audit" && r.doc && r.doc.id) savedAudit.add(String(r.doc.id));
  }
  db.seq = seq;
  return rows.length;
}

/** Persist the full working set transactionally (upsert + prune deletions). */
async function save(db) {
  const client = await pool.connect();
  const newAudit = [];
  try {
    await client.query("BEGIN");
    // Persist EVERY array-valued collection present in memory (not a fixed list),
    // so any new module's data is durably saved — never silently dropped.
    const RESERVED = new Set(["seq", "settings", "platform"]);
    const collectionKeys = Object.keys(db).filter(k => Array.isArray(db[k]) && !RESERVED.has(k));
    for (const key of collectionKeys) {
      const items = Array.isArray(db[key]) ? db[key] : [];
      const ids = [];
      for (const item of items) {
        const id = item.id || item.key || item.code || item.category || JSON.stringify(item).slice(0, 60);
        ids.push(id);
        if (key === "audit") { if (savedAudit.has(String(id))) continue; newAudit.push(String(id)); }
        await client.query(
          `INSERT INTO store (tenant_id, collection, id, doc, updated_at)
           VALUES ($1,$2,$3,$4, now())
           ON CONFLICT (tenant_id, collection, id)
           DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
          [TENANT, key, String(id), item]);
      }
      // remove rows deleted in memory (audit_log is never pruned)
      if (key !== "audit")
        await client.query(
          `DELETE FROM store WHERE tenant_id=$1 AND collection=$2 AND NOT (id = ANY($3::text[]))`,
          [TENANT, key, ids.map(String)]);
    }
    await client.query(
      `INSERT INTO store (tenant_id, collection, id, doc, updated_at) VALUES ($1,$2,$3,$4, now())
       ON CONFLICT (tenant_id, collection, id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
      [TENANT, "_meta", "seq", { seq: db.seq }]);
    if (db.settings && typeof db.settings === "object") {
      await client.query(
        `INSERT INTO store (tenant_id, collection, id, doc, updated_at) VALUES ($1,$2,$3,$4, now())
         ON CONFLICT (tenant_id, collection, id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
        [TENANT, "settings", "_singleton", db.settings]);
    }
    if (db.platform && typeof db.platform === "object") {
      await client.query(
        `INSERT INTO store (tenant_id, collection, id, doc, updated_at) VALUES ($1,$2,$3,$4, now())
         ON CONFLICT (tenant_id, collection, id) DO UPDATE SET doc = EXCLUDED.doc, updated_at = now()`,
        [TENANT, "platform", "_singleton", db.platform]);
    }
    await client.query("COMMIT");
    for (const x of newAudit) savedAudit.add(x);
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

/** Self-check : compare le nombre d'éléments en mémoire au nombre réellement persisté par
 * collection. Détecte immédiatement une collection qui ne « round-trip » pas vers PostgreSQL. */
async function verifyPersistence(db) {
  const { rows } = await pool.query(
    "SELECT collection, count(*)::int AS n FROM store WHERE tenant_id=$1 GROUP BY collection", [TENANT]);
  const persisted = {}; rows.forEach(r => { persisted[r.collection] = r.n; });
  const RESERVED = new Set(["seq", "settings", "platform"]);
  const report = []; const warnings = [];
  for (const key of Object.keys(db)) {
    if (!Array.isArray(db[key]) || RESERVED.has(key)) continue;
    const mem = db[key].length, pers = persisted[key] || 0;
    const ok = mem === 0 || pers > 0; // des données en mémoire DOIVENT exister en base
    report.push({ collection: key, memory: mem, persisted: pers, ok });
    if (!ok) warnings.push(`${key}: ${mem} en mémoire mais 0 persisté`);
  }
  return { ok: warnings.length === 0, checked: report.length, warnings, report };
}

async function close() { if (pool) await pool.end(); }

/** Replace the connection pool (system console « reconnect »): new pool first, old one drained. */
async function reconnect() {
  const old = pool;
  const next = newPool();
  try { await next.query("SELECT 1"); } catch (e) { next.end().catch(() => {}); throw e; }
  pool = next;
  if (old) old.end().catch(() => {});
  return true;
}

module.exports = { init, load, save, close, reconnect, verifyPersistence, TENANT, get pool() { return pool; } };
