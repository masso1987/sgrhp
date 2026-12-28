"use strict";
/*
 * Compile tout le JavaScript de l'application (src/, db/, main.js) en bytecode V8 (.jsc) avec
 * l'exécutable Electron qui sera livré (ELECTRON_RUN_AS_NODE=1), puis remplace chaque fichier .js
 * par un chargeur de deux lignes. Le code source lisible ne part donc pas chez le client.
 * Usage (appelé par build.js) : electron compile-bytecode.js <dossier .stage/app>
 */
const fs = require("fs");
const path = require("path");
const bytenode = require("bytenode");

const root = process.argv[2];
if (!root) { console.error("dossier manquant"); process.exit(1); }
const files = [];
const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name);
  // src/desktop/ui : fichiers servis au navigateur, à laisser en JavaScript.
  if (e.isDirectory()) { if (p !== path.join(root, "src", "desktop", "ui")) walk(p); } else if (e.name.endsWith(".js")) files.push(p); } };
walk(path.join(root, "src")); walk(path.join(root, "db")); files.push(path.join(root, "main.js"));

let n = 0;
for (const f of files) {
  const out = f.replace(/\.js$/, ".jsc");
  bytenode.compileFile({ filename: f, output: out, compileAsModule: true });
  fs.writeFileSync(f, `"use strict";require("bytenode");module.exports=require("./${path.basename(out)}");\n`);
  n++;
}
console.log(`bytecode : ${n} fichiers compilés (V8 ${process.versions.v8}, Electron ${process.versions.electron || "?"})`);
