/**
 * Fichiers d'entrée des suites d'intégration (m3, m4b), générés à la volée avec les
 * dépendances du projet (pizzip, pdfkit) : aucun fichier binaire versionné, aucun outil
 * externe. Usage : node test/make_fixtures.js <dossier>   (ex. /tmp)
 *   - plain.docx      : Word valide SANS {{balise}} (texte « no tags here »)
 *   - fiche_test.pdf  : fiche de poste texte, avec les 6 rubriques attendues par /fiches
 */
const fs = require("fs");
const path = require("path");
const PizZip = require("pizzip");
const PDFDocument = require("pdfkit");

const out = process.argv[2] || "/tmp";
fs.mkdirSync(out, { recursive: true });

// --- plain.docx : document Word minimal sans balise ---
const zip = new PizZip();
zip.file("[Content_Types].xml",
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
  '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
  '<Default Extension="xml" ContentType="application/xml"/>' +
  '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
  "</Types>");
zip.file("_rels/.rels",
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
  '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
  "</Relationships>");
zip.file("word/document.xml",
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
  '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>' +
  "<w:p><w:r><w:t>Attestation</w:t></w:r></w:p>" +
  "<w:p><w:r><w:t>no tags here</w:t></w:r></w:p>" +
  "</w:body></w:document>");
fs.writeFileSync(path.join(out, "plain.docx"), zip.generate({ type: "nodebuffer" }));

// --- fiche_test.pdf : fiche de poste avec les 6 rubriques ---
const pdf = new PDFDocument();
const chunks = [];
pdf.on("data", c => chunks.push(c));
pdf.on("end", () => fs.writeFileSync(path.join(out, "fiche_test.pdf"), Buffer.concat(chunks)));
const sections = [
  ["Profil de poste", "Technicien de maintenance industrielle, BTS électrotechnique."],
  ["Missions", "Assurer la maintenance préventive et corrective des équipements."],
  ["Activités", "Diagnostiquer les pannes et rédiger les rapports d'intervention."],
  ["Avantages", "Prime de panier et transport pris en charge."],
  ["Risques professionnels", "Risque électrique et travail en hauteur."],
  ["Pénibilités", "Travail posté et port de charges."],
];
pdf.fontSize(16).text("Fiche de poste - Technicien");
for (const [h, body] of sections) { pdf.moveDown().fontSize(13).text(h); pdf.fontSize(11).text(body); }
pdf.end();
