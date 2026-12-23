# MBOKA Mon RH — version Windows

Application installable (`MBOKA-Mon-RH-Setup-<version>.exe`) qui fait tourner **le même code** que
portal.mboketech.com (`src/server.js` + `public/index.html`) dans une fenêtre Windows, protégée par
une licence signée par Mboka Tech.

## Ce que fait l'installateur

| Élément | Détail |
|---|---|
| Programme | `C:\Program Files\MBOKA Mon RH` (installation pour tous les utilisateurs du poste, droits administrateur demandés) |
| Données | `C:\ProgramData\MBOKA Mon RH` : `data\` (base JSON + clé de chiffrement), `uploads\`, `sauvegardes\`, `journaux\`, `licence.json` — jamais dans le dossier du programme |
| Raccourcis | menu Démarrer + bureau |
| Contrat | contrat de licence (EULA) affiché et à accepter : `build/eula.txt` — **projet à faire relire par un juriste** |
| Désinstallation | demande s'il faut effacer les données (par défaut : non, avec double confirmation). Une mise à jour ne touche jamais aux données |
| Réseau | n'écoute que sur `127.0.0.1` (ce poste seulement) |

## Premier lancement (chez le client)

1. **Activer la licence** : coller la clé `MBK1-…` remise par Mboka Tech (Internet nécessaire).
2. **Première configuration** : forme juridique, ville, représentant… (nom et NIU viennent de la licence),
   puis le compte administrateur. Aucune donnée ni compte de démonstration, aucun super-administrateur.
3. Connexion avec ce compte → l'application habituelle. Comme sur le portail, la **double
   authentification (TOTP)** est exigée pour les administrateurs : à la première connexion, scanner le
   QR code avec une application d'authentification (Google Authenticator, Microsoft Authenticator…).
   Les codes fonctionnent hors ligne. La règle se règle ensuite dans Paramètres > Sécurité.

Menu **Fichier** : sauvegarder maintenant, restaurer une sauvegarde, ouvrir le dossier des sauvegardes.
Menu **Aide > Licence** : état, contrôle immédiat, changer de clé, libérer le poste, bulletins de taux,
adresse du relais mobile.

## Licence

- Clé `MBK1-…` signée Ed25519 : raison sociale + NIU, employés actifs max., utilisateurs max., modules,
  postes max., date d'expiration. La clé **privée** reste sur le serveur ; le programme ne contient que la
  clé **publique** (dans l'archive protégée).
- Activation en ligne liée à l'ordinateur (empreinte = SHA-256 du MachineGuid Windows), nombre de postes limité.
- Contrôle automatique tous les **30 jours** ; sans contact, **60 jours de grâce** (bandeau orange),
  puis **consultation seule** (bandeau rouge) : tout reste lisible et exportable (PDF, Excel), aucune
  écriture (ni paie, ni saisie). Idem si la licence expire ou est révoquée. Reculer l'horloge du PC
  déclenche aussi la consultation seule jusqu'au prochain contrôle.
- Mention « MBOKA Mon RH — logiciel sous licence n° … délivrée à … » en petits caractères en bas de
  **chaque page de chaque PDF** (bulletins, factures, états, rapports) et en pied de page d'impression /
  propriétés des classeurs Excel.

### Côté serveur Mboka Tech (une seule fois)

```sh
# sur le VPS, hors du dépôt
node scripts/licence-keygen.js /opt/sgrhp/secrets
# dans l'environnement du conteneur :
LICENCE_PRIVATE_KEY_FILE=/opt/sgrhp/secrets/licence-private.pem   # monter le fichier en lecture seule
```

Copier ensuite `licence-public.pem` dans `desktop/licence-public.pem` (fichier public, peut être commité).
**Ne jamais régénérer la paire** : toutes les licences déjà remises deviendraient invalides.

Écran super-admin **Plateforme > Licences Windows** : créer une licence (la clé s'affiche, à envoyer au
client), voir les postes activés, libérer un poste, modifier modules / limites / date (pris en compte au
prochain contrôle), révoquer / rétablir, publier un bulletin de taux CNPS/IRPP.

## Services en ligne gardés par Mboka Tech

- **Mises à jour** : le programme interroge `https://portal.mboketech.com/desktop/updates/latest.yml`
  toutes les 12 h, télécharge, puis propose de redémarrer (sauvegarde faite avant). Publier une version :
  copier `latest.yml` et `MBOKA-Mon-RH-Setup-<version>.exe` (+ `.blockmap`) de `desktop/dist/` dans
  `uploads/desktop-updates/` du serveur (ou le dossier `DESKTOP_UPDATES_DIR`).
- **Bulletins de taux** (CNPS, IRPP, CFC, FNE, abattements) : publiés par le super-admin, reçus au contrôle
  suivant, affichés dans Aide > Licence ; **jamais appliqués automatiquement** — l'administrateur de la
  société clique « Appliquer » (historique dans le journal d'audit).
- **Relais mobile** : l'ordinateur ouvre une connexion sortante vers le portail ; les téléphones utilisent
  `https://portal.mboketech.com/relay/<code>` (affiché dans Aide > Licence) comme « Serveur » dans l'appli
  mobile. Seule l'API mobile `/api/v1` passe. Aucun port à ouvrir chez le client.
- **Sauvegarde en ligne** : l'écran habituel *Sauvegarde & stockage* (S3, Azure, SFTP…) fonctionne tel quel.

## Fabriquer l'installateur

Prérequis : Windows, Node.js 22+, accès Internet.

```powershell
cd desktop
npm install
node node_modules/electron/install.js   # si npm a bloqué le téléchargement d'Electron
node build.js
```

Résultat : `desktop/dist/MBOKA-Mon-RH-Setup-<version>.exe`. La version vient de `package.json` (racine)
ou de `APP_VERSION`.

Protection du code :
- tout le JavaScript serveur (`src/`, `db/`) et le lanceur sont compilés en **bytecode V8** (bytenode) :
  aucun source lisible dans l'installation ;
- archive `app.asar` avec **contrôle d'intégrité** intégré à l'exécutable : un fichier modifié → le
  programme refuse de démarrer ;
- **fusibles Electron** : pas de mode Node (`ELECTRON_RUN_AS_NODE`), pas d'inspecteur, pas de
  `NODE_OPTIONS`, chargement depuis l'archive uniquement ;
- `public/index.html` (l'interface) reste lisible dans l'archive : c'est déjà le cas sur le portail.

### Signature de code (à acheter)

L'installateur n'est **pas signé** tant qu'aucun certificat n'est fourni : Windows SmartScreen affichera
« Éditeur inconnu ». Il faut un certificat de signature de code au nom de **Mboka Tech** (OV ou EV,
chez DigiCert, Sectigo, GlobalSign… ; depuis 2023 la clé est fournie sur jeton matériel ou en service
cloud — par exemple Azure Trusted Signing, ou SSL.com eSigner). Ensuite :

```powershell
$env:CSC_LINK = "C:\chemin\certificat.pfx"      # ou configuration du service cloud de l'autorité
$env:CSC_KEY_PASSWORD = "…"
node build.js
```

Avec un certificat, l'exécutable, le désinstallateur et l'installateur sont signés (horodatage RFC 3161)
et les mises à jour ne sont acceptées que si elles sont signées par « Mboka Tech ».

## Limites connues

- Pointage mobile : par le relais, tant que ce PC est allumé, l'application ouverte et Internet disponible.
  Le réseau local (autres PC du bureau, téléphones en Wi-Fi) viendra en option plus tard.
- E-mails (notifications, mots de passe oubliés) et notifications push Firebase : Internet nécessaire.
- Les données et les sauvegardes automatiques sont **sur ce PC** : copier régulièrement le dossier
  `sauvegardes` ailleurs ou activer la sauvegarde en ligne.
- Stockage : fichier JSON. SQL Server 2019 viendra dans une version suivante (adaptateur + outil de migration).
- Les classeurs Excel produits avec SheetJS portent la mention de licence dans leurs propriétés de fichier
  (pas de pied de page, non pris en charge par cette bibliothèque) ; les documents Word (modèles DOCX) ne
  portent pas la mention.
- Protection : elle décourage la copie et la modification ; aucun système exécuté chez le client n'est
  inviolable. La valeur gardée en ligne (mises à jour, taux, relais) reste la meilleure protection.
