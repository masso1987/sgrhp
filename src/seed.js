/** Seeds demo users (password: demo123), the 20 document types (§2.3) and portfolios. */
const { db, save, id } = require("./store");
const { hash } = require("./auth");

const DOC_TYPES = [
  ["I","Employment application to the General Manager","PDF","Demande d'emploi adressée au Directeur Général"],
  ["II","Detailed location plan","PDF/IMG","Plan de localisation détaillé"],
  ["III","ID photo","IMG","Photo d'identité (4x4)"],
  ["IV","Birth certificate","PDF","Acte de naissance"],
  ["V","National ID card (CNI) - with validity date","PDF/IMG","Carte nationale d'identité (CNI) - avec date de validité"],
  ["VI","Marriage certificate (if applicable)","PDF","Acte de mariage (le cas échéant)"],
  ["VII","Diplomas / certificates / habilitations","PDF","Diplômes / certificats / habilitations"],
  ["VIII","Previous work certificates","PDF","Certificats de travail antérieurs"],
  ["IX","Updated CV","PDF/DOCX","Curriculum vitae à jour"],
  ["X","Bank identity statement (RIB)","PDF/IMG","Relevé d'identité bancaire (RIB)"],
  ["XI","CNPS affiliation certificate","PDF","Attestation d'affiliation CNPS"],
  ["XII","Previous employer termination notice","PDF","Attestation de cessation de l'employeur précédent"],
  ["XIII","Hiring notice","PDF","Note d'embauche"],
  ["XIV","Affiliation control statement","PDF","État de contrôle d'affiliation"],
  ["XV","Sanctions (positive or negative)","PDF","Sanctions (positives ou négatives)"],
  ["XVI","Medical visits (history) - expiry alert","PDF","Visites médicales (historique) - alerte d'expiration"],
  ["XVII","Criminal record extract","PDF","Extrait de casier judiciaire"],
  ["XVIII","Job description (PDF/Excel upload)","PDF/XLSX","Fiche de poste (PDF/Excel)"],
  ["XIX","Decision management (PDF/Excel upload)","PDF/XLSX","Gestion des décisions (PDF/Excel)"],
  ["XX","Other complementary documents","PDF/XLSX","Autres documents complémentaires"],
];
const CNI = "V";


/** Baseline data for one tenant (referentials, conventions, contract config, career
 *  paths, default portfolios), all stamped with tenantId. Idempotent per tenant. */
function seedTenantData(tid) {
  const has = (coll) => (db[coll] || []).some(x => (x.tenantId || "t1") === tid);
  try { require("./payroll/seed").seedPayroll(tid); } catch (e) { console.error("payroll seed:", e.message); }
  try { require("./billing/seed").seedBilling(tid); } catch (e) { console.error("billing seed:", e.message); }

  if (!has("referentials")) {
    const R = [
      { key: "collectiveAgreements", label: "Conventions collectives", tag: "collective_agreement", system: true,
        values: ["Convention collective nationale du Commerce","Convention collective des Industries de Transformation",
                 "Convention collective des Entreprises de Prestations de Services","Convention collective de la Sécurité privée"] },
      { key: "categories", label: "Catégories / échelons (convention)", tag: "contract_category", system: true,
        values: ["A1","A2","A3","B1","B2","B3","C1","C2","C3","D1","D2","D3","E1","E2"] },
      { key: "positions", label: "Postes / métiers", tag: "contract_position", system: true,
        values: ["Assistant RH","Technicien électricien","Agent de sécurité","Comptable","Chauffeur","Secrétaire de direction","Agent d'entretien"] },
      { key: "workCities", label: "Lieux de travail", tag: "contract_workCity", system: true,
        values: ["Douala","Yaoundé","Bafoussam","Garoua","Limbé","Kribi","Maroua"] },
      { key: "signatureCities", label: "Lieux de signature", tag: "signature_city", system: true, values: ["Douala","Yaoundé"] },
      { key: "maritalStatuses", label: "Situations matrimoniales", tag: "employee_maritalStatus", system: true,
        values: ["Célibataire","Marié(e)","Divorcé(e)","Veuf/Veuve"] },
      { key: "paymentMethods", label: "Modes de paiement", tag: "contract_paymentMethod", system: true,
        values: ["Virement","Chèque","Espèces","Orange Money","MOMO"] },
      { key: "clientCompanies", label: "Entreprises utilisatrices (clients)", tag: "client_company", system: true,
        values: ["ENEO","Orange Cameroun S.A.","MTN Cameroon","Société Générale Cameroun","Dangote Cement"] },
      { key: "decisionTypes", label: "Types de décisions & sanctions", tag: null, system: true,
        values: ["Promotion","Mutation","Avancement","Félicitations (sanction positive)","Avertissement","Blâme","Mise à pied (sanction négative)"] },
      { key: "leaveTypes", label: "Types de congés & permissions", tag: null, system: true,
        values: ["Congé annuel","Permission exceptionnelle","Congé maladie","Congé maternité","Solde de tout compte"] },
      { key: "avenantTypes", label: "Types d'avenants", tag: null, system: true,
        values: ["Avenant salarial","Avenant de catégorie","Avenant de durée","Avenant de mutation","Avenant de renouvellement"] },
    ];
    // referentials are keyed by `key`; give each a composite id so tenants don't collide
    for (const r of R) db.referentials.push({ ...r, id: id("ref"), tenantId: tid });
  }

  const defaultGrid = [
    { category: "A1", baseSalary: 45000 }, { category: "A2", baseSalary: 55000 }, { category: "A3", baseSalary: 65000 },
    { category: "B1", baseSalary: 80000 }, { category: "B2", baseSalary: 95000 }, { category: "B3", baseSalary: 115000 },
    { category: "C1", baseSalary: 140000 }, { category: "C2", baseSalary: 170000 }, { category: "C3", baseSalary: 200000 },
    { category: "D1", baseSalary: 250000 }, { category: "D2", baseSalary: 310000 }, { category: "D3", baseSalary: 380000 },
    { category: "E1", baseSalary: 460000 }, { category: "E2", baseSalary: 560000 }];

  if (!has("conventions")) {
    // Grille officielle CCN Commerce 2024 (catégories 1..12 x échelons A..F ; codes en chiffres : 5A, 10F).
    const COMMERCE_2024 = { 1:[60473,62732,64987,67243,69498,71754], 2:[71754,76362,81016,85673,90280,94935],
      3:[93256,101414,109574,117732,125845,133974], 4:[108600,116550,124500,132451,141180,148350],
      5:[124652,131878,139104,146368,153593,160820], 6:[150355,158082,165846,173573,181373,189063],
      7:[156222,168616,180936,193293,205649,218005], 8:[218005,232548,247092,261598,276143,290723],
      9:[245736,267234,288732,310229,331728,353225], 10:[290270,305783,320927,336107,351253,366432],
      11:[366484,381577,396722,412010,427035,442225], 12:[442225,457370,472550,487728,502873,518051] };
    const ECH = ["A","B","C","D","E","F"], PCT = {1:30,2:30,3:30,4:11,5:11,6:7.5,7:7.5,8:7.5,9:4,10:4,11:4,12:4};
    const commerceGrid = () => { const r = []; for (let c=1;c<=12;c++) ECH.forEach((e,i)=>r.push({ category: c+e, label: "Catégorie "+c+" échelon "+e, baseSalary: COMMERCE_2024[c][i], pct: PCT[c] })); return r; };
    const names = (db.referentials.find(r => (r.tenantId||"t1")===tid && r.key === "collectiveAgreements")?.values)
      || ["Convention Collective Nationale du Commerce"];
    for (const name of names) {
      const isCom = /commerce/i.test(name);
      db.conventions.push({ id: id("cnv"), tenantId: tid, name, grid: isCom ? commerceGrid() : defaultGrid.map(g => ({ ...g })), gridSource: isCom ? "officiel 2024" : undefined });
    }
  }
  if (!has("contractTypes")) {
    db.contractTypes.push(
      { id: id("ctt"), tenantId: tid, name: "CDI", fixedTerm: false, system: true, versions: [{ v: 1, at: new Date().toISOString(), by: "seed", changes: "created" }] },
      { id: id("ctt"), tenantId: tid, name: "CDD", fixedTerm: true, system: true, versions: [{ v: 1, at: new Date().toISOString(), by: "seed", changes: "created" }] });
  }
  if (!has("salaryElements")) {
    db.salaryElements.push(
      { id: id("sel"), tenantId: tid, name: "Salaire de base", tag: "salary_base", rubriqueCode: "1000" },
      { id: id("sel"), tenantId: tid, name: "Indemnité de transport", tag: "allowance_transport", rubriqueCode: "3513" },
      { id: id("sel"), tenantId: tid, name: "Indemnité de logement", tag: "allowance_housing", rubriqueCode: "3510" },
      { id: id("sel"), tenantId: tid, name: "Indemnité de salissure", tag: "allowance_dirt", rubriqueCode: "2129" },
      { id: id("sel"), tenantId: tid, name: "Prime de rendement", tag: "bonus_performance", rubriqueCode: "2127" });
  }
  if (!has("salaryGrid"))
    for (const g of defaultGrid) db.salaryGrid.push({ ...g, id: id("sg"), tenantId: tid });
  if (!has("careerPaths")) {
    db.careerPaths.push(
      { id: id("path"), tenantId: tid, name: "Filière technique", stages: ["Technicien","Technicien senior","Chef d'équipe","Superviseur de site","Responsable d'exploitation"] },
      { id: id("path"), tenantId: tid, name: "Filière administrative", stages: ["Assistant","Chargé de dossier","Chef de service","Directeur adjoint"] });
  }
}

function seed() {
  if (db.users.length) return;
  db.docTypes = DOC_TYPES.map(([code, label, formats, labelFr]) => ({ code, label, labelFr, formats }));

  const pf1 = { id: id("pf"), tenantId: "t1", name: "Industrial Clients", required: ["I","III","IV","V","VII","IX","X","XI","XVI"], requiredCreation: ["V"] };
  const pf2 = { id: id("pf"), tenantId: "t1", name: "Banking & Services", required: ["I","III","IV","V","VII","VIII","IX","X","XVII"], requiredCreation: ["V"] };
  const pf3 = { id: id("pf"), tenantId: "t1", name: "Head Office Staff",  required: ["III","IV","V","IX","X"], requiredCreation: ["V"] };
  db.portfolios.push(pf1, pf2, pf3);

  const mk = (email, fullName, role, portfolioIds = []) =>
    db.users.push({ id: id("usr"), tenantId: "t1", email, fullName, role, portfolioIds, password: hash("demo123"), active: true });
  mk("gpf@cible-rh.ci", "Aïcha KABORÉ", "GPF", [pf1.id, pf2.id]);
  mk("cd@cible-rh.ci", "Jean-Marc TANO", "CD");
  mk("rj@cible-rh.ci", "Me. Solange BAMBA", "RJ");
  mk("ui@cible-rh.ci", "Paul N'GUESSAN", "UI");
  mk("admin@cible-rh.ci", "Ferdine MASSO", "ADM");


  if (!db.tenants.length) db.tenants.push({
    id: "t1", status: "ACTIVE", createdAt: new Date().toISOString(), createdBy: "seed",
    name: "Cible RH Emploi S.A.", acronym: "CRHE", legalForm: "SA",
    rccm: "RC/DLA/2018/M/5228", niu: "M10300015976N", cnpsEmployer: "",
    shareCapital: "35000000", sector: "Gestion des ressources humaines",
    hqAddress: "Immeuble Chine/Cameroun, Akwa", hqCity: "Douala", bp: "3462",
    phone: "+237 699 68 36 03", email: "contact@ciblerh-emploi.com",
    legalRep: "Dr Théodoret-Marie FANSI", legalRepTitle: "Directeur Général",
    website: "", logo: "", modules: ["hr", "careers"] });
  db.employees.push({
    id: id("emp"), tenantId: "t1", portfolioId: pf1.id,
    firstName: "Karim", lastName: "OUATTARA",
    hireDate: "2026-03-02", birthDate: "1994-06-14", birthPlace: "Bouaké",
    maritalStatus: "Married", address: "Cocody, Abidjan", phone: "+225 07 09 44 12",
    email: "k.ouattara@mail.ci", emergencyContact: "Awa Ouattara - +225 05 40 22 18",
    cniNumber: "CI00248837", cniExpiry: "2026-09-04", cnpsNumber: "118-224-587",
    contract: { type: "CDI", category: "B2", step: "3", paymentMethod: "TRANSFER", bankIban: "CI042 01001 ****8817", startDate: "2026-03-02" },
    status: "DRAFT", createdBy: "seed", createdAt: new Date().toISOString(),
  });
  seedTenantData("t1");
  { const cnv = db.conventions.find(c => (c.tenantId||"t1")==="t1");
    for (const pf of db.portfolios) if (!pf.conventionId && (pf.tenantId||"t1")==="t1") pf.conventionId = cnv && cnv.id; }
  save();
  console.log("Seeded: 5 users (password demo123), 3 portfolios, 20 doc types, 1 employee");
}
function seedCareer() {
  if (!db.careerPaths.length) {
    db.careerPaths.push(
      { id: id("path"), name: "Filière technique", stages: ["Technicien", "Technicien senior", "Chef d'équipe", "Superviseur de site", "Responsable d'exploitation"] },
      { id: id("path"), name: "Filière administrative", stages: ["Assistant", "Chargé de dossier", "Chef de service", "Directeur adjoint"] });
  }
}
function seedConventions() {
  if (db.conventions.length) return;
  const defaultGrid = [
    { category: "A1", baseSalary: 45000 }, { category: "A2", baseSalary: 55000 }, { category: "A3", baseSalary: 65000 },
    { category: "B1", baseSalary: 80000 }, { category: "B2", baseSalary: 95000 }, { category: "B3", baseSalary: 115000 },
    { category: "C1", baseSalary: 140000 }, { category: "C2", baseSalary: 170000 }, { category: "C3", baseSalary: 200000 },
    { category: "D1", baseSalary: 250000 }, { category: "D2", baseSalary: 310000 }, { category: "D3", baseSalary: 380000 },
    { category: "E1", baseSalary: 460000 }, { category: "E2", baseSalary: 560000 }];
  // Grille officielle CCN Commerce 2024 (catégories 1..12 x échelons A..F), codes en chiffres (5A, 10F).
  const COMMERCE_2024 = { 1:[60473,62732,64987,67243,69498,71754], 2:[71754,76362,81016,85673,90280,94935],
    3:[93256,101414,109574,117732,125845,133974], 4:[108600,116550,124500,132451,141180,148350],
    5:[124652,131878,139104,146368,153593,160820], 6:[150355,158082,165846,173573,181373,189063],
    7:[156222,168616,180936,193293,205649,218005], 8:[218005,232548,247092,261598,276143,290723],
    9:[245736,267234,288732,310229,331728,353225], 10:[290270,305783,320927,336107,351253,366432],
    11:[366484,381577,396722,412010,427035,442225], 12:[442225,457370,472550,487728,502873,518051] };
  const ECH = ["A","B","C","D","E","F"], PCT = {1:30,2:30,3:30,4:11,5:11,6:7.5,7:7.5,8:7.5,9:4,10:4,11:4,12:4};
  const commerceGrid = () => { const r = []; for (let c=1;c<=12;c++) ECH.forEach((e,i)=>r.push({ category: c+e, label: "Catégorie "+c+" échelon "+e, baseSalary: COMMERCE_2024[c][i], pct: PCT[c] })); return r; };
  const names = (db.referentials.find(r => r.key === "collectiveAgreements")?.values) ||
    ["Convention Collective Nationale du Commerce"];
  for (const name of names) {
    const isCom = /commerce/i.test(name);
    db.conventions.push({ id: id("cnv"), name, grid: isCom ? commerceGrid() : defaultGrid.map(g => ({ ...g })), gridSource: isCom ? "officiel 2024" : undefined });
  }
  for (const pf of db.portfolios) if (!pf.conventionId) pf.conventionId = db.conventions[0].id;
}
function seedContractConfig() {
  seedConventions();
  if (!db.contractTypes.length) {
    db.contractTypes.push(
      { id: id("ctt"), name: "CDI", fixedTerm: false, system: true, versions: [{ v: 1, at: new Date().toISOString(), by: "seed", changes: "created" }] },
      { id: id("ctt"), name: "CDD", fixedTerm: true, system: true, versions: [{ v: 1, at: new Date().toISOString(), by: "seed", changes: "created" }] });
  }
  if (!db.salaryElements.length) {
    db.salaryElements.push(
      { id: id("sel"), name: "Salaire de base", tag: "salary_base" },
      { id: id("sel"), name: "Indemnité de transport", tag: "allowance_transport" },
      { id: id("sel"), name: "Indemnité de logement", tag: "allowance_housing" },
      { id: id("sel"), name: "Indemnité de salissure", tag: "allowance_dirt" },
      { id: id("sel"), name: "Prime de rendement", tag: "bonus_performance" });
  }
  if (!db.salaryGrid.length) {
    db.salaryGrid = [
      { category: "A1", baseSalary: 45000 }, { category: "A2", baseSalary: 55000 }, { category: "A3", baseSalary: 65000 },
      { category: "B1", baseSalary: 80000 }, { category: "B2", baseSalary: 95000 }, { category: "B3", baseSalary: 115000 },
      { category: "C1", baseSalary: 140000 }, { category: "C2", baseSalary: 170000 }, { category: "C3", baseSalary: 200000 },
      { category: "D1", baseSalary: 250000 }, { category: "D2", baseSalary: 310000 }, { category: "D3", baseSalary: 380000 },
      { category: "E1", baseSalary: 460000 }, { category: "E2", baseSalary: 560000 }];
  }
}
function seedReferentials() {
  if (db.referentials.length) return;
  db.referentials.push(
    { key: "collectiveAgreements", label: "Conventions collectives", tag: "collective_agreement", system: true,
      values: ["Convention collective nationale du Commerce",
               "Convention collective des Industries de Transformation",
               "Convention collective des Entreprises de Prestations de Services",
               "Convention collective de la Sécurité privée"] },
    { key: "categories", label: "Catégories / échelons (convention)", tag: "contract_category", system: true,
      values: ["A1","A2","A3","B1","B2","B3","C1","C2","C3","D1","D2","D3","E1","E2"] },
    { key: "positions", label: "Postes / métiers", tag: "contract_position", system: true,
      values: ["Assistant RH","Technicien électricien","Agent de sécurité","Comptable",
               "Chauffeur","Secrétaire de direction","Agent d'entretien"] },
    { key: "workCities", label: "Lieux de travail", tag: "contract_workCity", system: true,
      values: ["Douala","Yaoundé","Bafoussam","Garoua","Limbé","Kribi","Maroua"] },
    { key: "signatureCities", label: "Lieux de signature", tag: "signature_city", system: true,
      values: ["Douala","Yaoundé"] },
    { key: "maritalStatuses", label: "Situations matrimoniales", tag: "employee_maritalStatus", system: true,
      values: ["Célibataire","Marié(e)","Divorcé(e)","Veuf/Veuve"] },
    { key: "paymentMethods", label: "Modes de paiement", tag: "contract_paymentMethod", system: true,
      values: ["Virement","Chèque","Espèces","Orange Money","MOMO"] },
    { key: "clientCompanies", label: "Entreprises utilisatrices (clients)", tag: "client_company", system: true,
      values: ["ENEO","Orange Cameroun S.A.","MTN Cameroon","Société Générale Cameroun","Dangote Cement"] },
    { key: "decisionTypes", label: "Types de décisions & sanctions", tag: null, system: true,
      values: ["Promotion","Mutation","Avancement","Félicitations (sanction positive)",
               "Avertissement","Blâme","Mise à pied (sanction négative)"] },
    { key: "leaveTypes", label: "Types de congés & permissions", tag: null, system: true,
      values: ["Congé annuel","Permission exceptionnelle","Congé maladie","Congé maternité","Solde de tout compte"] },
    { key: "avenantTypes", label: "Types d'avenants", tag: null, system: true,
      values: ["Avenant salarial","Avenant de catégorie","Avenant de durée","Avenant de mutation","Avenant de renouvellement"] }
  );
}
// Ensure referentials exist even on older databases
function ensureAccounts() {
  const { hash } = require("./auth");
  // Platform super-administrator (added after initial deployments)
  // Mot de passe initial : fourni par l'exploitant (SADM_INITIAL_PASSWORD), sinon tiré au hasard et
  // affiché une seule fois dans le journal, à changer à la première connexion. Plus aucun mot de passe
  // fixe dans le code.
  const envPw = process.env.SADM_INITIAL_PASSWORD;
  if (!db.users.some(u => u.role === "SADM")) {
    const pw = envPw || require("crypto").randomBytes(12).toString("base64url");
    db.users.push({ id: id("usr"), email: "superadmin@sgrhp.io", fullName: "Super Administrateur",
      role: "SADM", tenantId: "platform", portfolioIds: [], password: hash(pw), active: true,
      ...(envPw ? {} : { mustChangePassword: true }) });
    console.log("Ensured super-admin account: superadmin@sgrhp.io — mot de passe initial : " + (envPw ? "(SADM_INITIAL_PASSWORD)" : pw) + (envPw ? "" : " (à changer à la première connexion)"));
  }
  // Un compte super-administrateur encore protégé par l'ancien mot de passe par défaut (publié dans
  // le code) doit en changer à sa prochaine connexion.
  if (!envPw) {
    const { verifyPw } = require("./auth");
    const LEGACY = ["Superadmin", "2026"].join("");
    for (const u of db.users) if (u.role === "SADM" && !u.mustChangePassword && u.password && verifyPw(LEGACY, u.password)) {
      u.mustChangePassword = true;
      console.warn("Super-admin " + u.email + " : ancien mot de passe par défaut détecté, changement obligatoire à la prochaine connexion.");
    }
  }
  // First tenant record if the platform has none
  if (!db.tenants || !db.tenants.length) {
    db.tenants = db.tenants || [];
    db.tenants.push({ id: "t1", status: "ACTIVE", createdAt: new Date().toISOString(), createdBy: "seed",
      name: "Cible RH Emploi S.A.", acronym: "CRHE", legalForm: "SA",
      rccm: "RC/DLA/2018/M/5228", niu: "M10300015976N", cnpsEmployer: "",
      shareCapital: "35000000", sector: "Gestion des ressources humaines",
      hqAddress: "Immeuble Chine/Cameroun, Akwa", hqCity: "Douala", bp: "3462",
      phone: "+237 699 68 36 03", email: "contact@ciblerh-emploi.com",
      legalRep: "Dr Théodoret-Marie FANSI", legalRepTitle: "Directeur Général",
      website: "", logo: "", modules: ["hr", "careers"] });
  }
  save();
}
function backfillDocTypes() {
  // Backfill bilingual labels + requiredCreation on databases seeded before this change.
  const FR = {}; for (const [code,,, labelFr] of DOC_TYPES) FR[code] = labelFr;
  (db.docTypes || []).forEach(d => { if (!d.labelFr && FR[d.code]) d.labelFr = FR[d.code]; });
  (db.portfolios || []).forEach(p => { if (!Array.isArray(p.requiredCreation)) p.requiredCreation = [CNI]; });
}
function ensureReferentials() { seedTenantData("t1"); ensureAccounts(); backfillDocTypes(); save(); }

/**
 * Permissions exceptionnelles légales (Cameroun — Code du travail, art. 89 &
 * conventions collectives). Par défaut NON déductibles du congé payé, dans la
 * limite annuelle usuelle de 10 jours ouvrables. Les jours sont des valeurs par
 * défaut, modifiables par l'administrateur selon la convention applicable.
 * Idempotent : ne crée que ce qui manque (repérage par clé légale).
 */
const CM_LEGAL_PERMISSIONS = [
  { key: "mariage_salarie", label: "MARIAGE DU TRAVAILLEUR", days: 4 },
  { key: "mariage_enfant", label: "MARIAGE D'UN ENFANT", days: 2 },
  { key: "naissance", label: "NAISSANCE D'UN ENFANT (PATERNITÉ)", days: 3 },
  { key: "deces_conjoint", label: "DÉCÈS DU CONJOINT", days: 5 },
  { key: "deces_ascendant", label: "DÉCÈS PÈRE / MÈRE", days: 3 },
  { key: "deces_enfant", label: "DÉCÈS D'UN ENFANT", days: 3 },
  { key: "deces_fratrie", label: "DÉCÈS FRÈRE / SŒUR", days: 2 },
  { key: "deces_belle_famille", label: "DÉCÈS BEAU-PÈRE / BELLE-MÈRE", days: 2 },
  { key: "demenagement", label: "DÉMÉNAGEMENT", days: 1 },
  { key: "bapteme_communion", label: "BAPTÊME / COMMUNION D'UN ENFANT", days: 1 },
];
function ensureLegalPermissionTypes(tid) {
  const t = tid || "t1";
  if (!Array.isArray(db.permissionTypes)) db.permissionTypes = [];
  const have = new Set(db.permissionTypes.filter(p => (p.tenantId || "t1") === t && p.legalKey).map(p => p.legalKey));
  let added = 0;
  for (const p of CM_LEGAL_PERMISSIONS) {
    if (have.has(p.key)) continue;
    db.permissionTypes.push({ id: id("pty"), tenantId: t, label: p.label, deductible: false,
      legal: true, legalKey: p.key, country: "CM", defaultDays: p.days, fields: [], active: true,
      createdAt: new Date().toISOString() });
    added++;
  }
  if (added) save();
  return added;
}
module.exports = { seed, ensureReferentials, seedTenantData, CNI, ensureLegalPermissionTypes, CM_LEGAL_PERMISSIONS };
