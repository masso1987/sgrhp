# MBOKA Mon RH — version Windows

Application installable (`MBOKA-Mon-RH-Setup-<version>.exe`) qui fait tourner **le même code** que
portal.mboketech.com (`src/server.js` + `public/index.html`) dans une fenêtre Windows, protégée par
une licence signée par Mboka Tech.

## Ce que fait l'installateur

| Élément | Détail |
|---|---|
| Programme | `C:\Program Files\MBOKA Mon RH` (installation pour tous les utilisateurs du poste, droits administrateur demandés) |
| Données | `C:\ProgramData\MBOKA Mon RH` : `data\` (base JSON + clé de chiffrement), `stockage.json` (choix de la base), `uploads\`, `sauvegardes\`, `journaux\`, `licence.json` — jamais dans le dossier du programme |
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

## Base de données : fichier local ou SQL Server

Par défaut, les données sont dans un fichier sur ce PC (`data\db.json`). On peut choisir à la place
**Microsoft SQL Server** : menu **Fichier › Base de données…** (ou le lien « changer » sur l'écran de
première configuration). Après la première configuration, seul un administrateur connecté peut changer de base.

### Prérequis

- SQL Server **2016 ou plus récent** (2019, 2022 conseillés). **SQL Server Express** (gratuit) suffit :
  limite de **10 Go par base** (données uniquement ; les pièces jointes restent dans `uploads\` sur le PC),
  1 processeur (4 cœurs) et 1,4 Go de mémoire pour le moteur. Largement assez pour quelques milliers d'employés.
- Connexion TCP/IP activée : *Gestionnaire de configuration SQL Server › Configuration du réseau SQL Server ›
  Protocoles › TCP/IP : Activé*, puis redémarrer le service SQL Server.
- Instance nommée (ex. `SQLEXPRESS`) : démarrer le service **SQL Server Browser**, ou fixer un port TCP
  (ex. 1433) et le saisir dans « Port » en laissant « Instance » vide. Ouvrir ce port dans le pare-feu si
  SQL Server est sur un autre PC.
- Un compte avec le droit de créer la base (ou une base vide déjà créée par l'administrateur SQL, avec le
  rôle `db_owner` pour le compte de MBOKA Mon RH).

### Mise en place

1. **Fichier › Base de données…** → choisir **SQL Server**.
2. Renseigner : serveur (`localhost`, nom du PC ou adresse IP), instance (`SQLEXPRESS`) ou port, nom de la
   base (créée si elle n'existe pas), authentification :
   - **Connexion SQL Server** : identifiant + mot de passe d'une connexion SQL (mode d'authentification
     « mixte » à activer dans SSMS) ;
   - **Compte Windows** : domaine (ou nom du PC), utilisateur et mot de passe Windows (NTLM). L'authentification
     Windows « intégrée » sans mot de passe n'est pas prise en charge dans cette version.
   - « Chiffrer la connexion » (conseillé) et « Accepter le certificat du serveur » (nécessaire avec le
     certificat auto-signé d'une installation Express standard).
3. **Tester la connexion** : version, édition, base existante ou à créer, données déjà présentes.
4. Si la base est vide et que ce PC a déjà des données, cocher **Transférer les données actuelles** :
   elles sont copiées puis relues et comparées collection par collection. Le fichier local n'est **jamais**
   modifié ni supprimé. Une base qui contient déjà des données MBOKA n'est jamais écrasée : elles sont utilisées.
5. **Enregistrer et redémarrer** : une sauvegarde est faite, puis l'application redémarre sur SQL Server.

Le mot de passe est **chiffré par Windows** (DPAPI, via `safeStorage` d'Electron) dans
`C:\ProgramData\MBOKA Mon RH\stockage.json` ; il n'est lisible que par le compte Windows qui l'a enregistré
(un autre utilisateur du PC doit le ressaisir). Il n'est jamais dans le dépôt ni dans les sauvegardes.

Si SQL Server est injoignable au démarrage, l'application propose : *Réessayer*, *Modifier la connexion*
ou *Quitter*. Revenir au fichier local (même écran) recopie le contenu de SQL Server dans le fichier local
(l'ancien fichier est d'abord sauvegardé) ; la base SQL Server n'est pas modifiée.

Hors version Windows (serveur, essais) : variable `MSSQL_CONNECTION` (JSON :
`{"server":"localhost","instance":"SQLEXPRESS","database":"MbokaMonRH","auth":"sql","user":"…","password":"…"}`)
ou `MSSQL_CONFIG_FILE` (chemin d'un fichier JSON). Transfert en ligne de commande :
`node db/migrate-mssql.js chemin\db.json` (fichier → SQL Server) et
`node db/migrate-mssql.js --export export.json` (SQL Server → fichier).

### Sauvegardes avec SQL Server

- Les sauvegardes de l'application (automatique chaque jour, **Fichier › Sauvegarder maintenant**, avant
  chaque mise à jour ou changement de base) continuent de fonctionner : elles contiennent un **export complet**
  de la base (`data\db.json`, même format qu'en mode fichier), la clé de chiffrement des secrets et `uploads\`.
  **Restaurer une sauvegarde** remplace le contenu de la base SQL Server par celui de la sauvegarde (après une
  sauvegarde « avant-restauration »).
- En plus, faire des **sauvegardes natives SQL Server** (fichiers `.bak`) — SQL Server Express n'a pas
  d'Agent SQL, on planifie donc avec le Planificateur de tâches Windows :
  ```bat
  sqlcmd -S .\SQLEXPRESS -E -Q "BACKUP DATABASE [MbokaMonRH] TO DISK = N'D:\Sauvegardes\MbokaMonRH.bak' WITH INIT, CHECKSUM"
  ```
  (Éditions Standard/Enterprise : ajouter `, COMPRESSION` ; non disponible en Express.) Restauration :
  SSMS › Bases de données › Restaurer, **application fermée**. Copier les `.bak` hors du PC.
- Le dossier `uploads\` (pièces jointes, PDF générés) reste sur le PC dans les deux modes : il est dans les
  sauvegardes de l'application, pas dans SQL Server.

### Fonctionnement et limites

- L'application garde ses données en mémoire et les écrit dans une table `dbo.mboka_store` (une ligne par
  enregistrement, document JSON) : seules les lignes modifiées sont envoyées, dans une transaction.
  Ce n'est pas un schéma relationnel destiné à être modifié à la main : ne pas éditer les tables dans SSMS
  pendant que l'application est ouverte.
- **Une seule instance de l'application par base** : un verrou (`dbo.mboka_lease`) empêche un 2e PC d'ouvrir
  la même base et d'écraser les données du premier. Pour travailler à plusieurs PC, utiliser le **réseau local**
  (un poste serveur sur SQL Server, des postes clients) : voir « Réseau local ».
- Le chargement initial lit toute la base : avec une base de plusieurs Go, le démarrage prend plus de temps.
- La console système (super-administrateur, version en ligne) n'a pas d'éditeur SQL pour SQL Server.

## Réseau local : plusieurs PC du bureau

Plusieurs PC peuvent travailler **sur les mêmes données, en temps réel** : un PC est le **poste serveur**
(il garde les données, fichier local ou SQL Server, et fait les sauvegardes), les autres sont des
**postes clients** (ils affichent l'application du poste serveur ; rien n'est stocké sur eux). Chaque
utilisateur se connecte avec son propre compte ; les droits, la licence et ses limites (nombre
d'utilisateurs, d'employés, modules) sont ceux du poste serveur.

### Mettre en place

1. **Poste serveur** (le PC qui reste allumé, idéalement relié au réseau par câble) : installer, activer la
   licence, configurer la société comme d'habitude, puis **Fichier › Réseau local…** → **Poste serveur** →
   *Enregistrer et redémarrer* (compte administrateur requis). L'écran affiche ensuite :
   - l'**adresse** du PC (ex. `192.168.1.10`) ou son nom, et le **port** (`47821` par défaut) ;
   - le **code de jumelage** (ex. `779E-E838-821E`).
2. **Chaque poste client** : installer MBOKA Mon RH (même installateur), au premier lancement cliquer
   **Se connecter à un poste serveur…** (sur l'écran de licence ; ou **Fichier › Réseau local…** plus tard),
   choisir **Poste client**, saisir l'adresse, le port et le code, **Vérifier**, puis *Enregistrer et redémarrer*.
   Aucune licence n'est à activer sur un poste client.

### Sécurité

- Les échanges sur le réseau sont **chiffrés (HTTPS)** avec un certificat créé par le poste serveur
  (`C:\ProgramData\MBOKA Mon RH\reseau\`). Le code de jumelage est l'empreinte de ce certificat : le poste
  client vérifie qu'il correspond, puis **n'accepte plus que ce certificat**. Un autre appareil qui
  prendrait l'adresse du poste serveur est refusé (« Certificat du poste serveur différent de celui jumelé »).
- Si le poste serveur est réinstallé ou si son dossier `reseau\` est supprimé, un nouveau certificat (et un
  nouveau code) est créé : refaire le jumelage sur chaque poste client.
- Pare-feu : l'installateur autorise MBOKA Mon RH sur le port `47821` pour les **réseaux privés uniquement**.
  Le réseau du bureau doit être de type « Privé » dans Windows (*Paramètres › Réseau et Internet › Propriétés*).
  Avec un autre port, Windows demande l'autorisation au premier démarrage du partage : cocher « Réseaux privés ».
  Règle manuelle (administrateur) :
  ```bat
  netsh advfirewall firewall add rule name="MBOKA Mon RH (poste serveur)" dir=in action=allow program="C:\Program Files\MBOKA Mon RH\MBOKA Mon RH.exe" protocol=TCP localport=47821 profile=private
  ```
- Le partage n'est jamais ouvert vers Internet : ne pas rediriger ce port sur la box ou le routeur.

### Fonctionnement et limites

- Le poste serveur doit être **allumé, l'application ouverte** (pas de mise en veille pendant les heures de
  travail : *Paramètres › Système › Alimentation*). S'il s'arrête, les postes clients affichent « Poste serveur
  injoignable » avec *Réessayer*. Donner au poste serveur une **adresse IP fixe** (réservation DHCP sur la box)
  évite de refaire la configuration des postes clients.
- Les sauvegardes, la base de données (fichier ou SQL Server), le relais mobile et les mises à jour des taux
  sont gérés sur le poste serveur. Chaque PC reçoit ses propres mises à jour du programme.
- SQL Server se combine avec le réseau local : le poste serveur utilise SQL Server, les postes clients passent
  par lui. Plusieurs postes **serveurs** sur une même base SQL Server restent refusés (verrou), par sécurité.
- Les impressions et téléchargements (PDF, Excel) se font sur le poste client qui les demande.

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
  Les autres PC du bureau passent par le réseau local (poste serveur / postes clients) ; les téléphones en
  Wi-Fi direct ne sont pas encore pris en charge (le relais reste nécessaire).
- E-mails (notifications, mots de passe oubliés) et notifications push Firebase : Internet nécessaire.
- Les données et les sauvegardes automatiques sont **sur ce PC** : copier régulièrement le dossier
  `sauvegardes` ailleurs ou activer la sauvegarde en ligne.
- Stockage : fichier local ou SQL Server 2016+ (voir « Base de données »), un seul poste par base.
- Les classeurs Excel produits avec SheetJS portent la mention de licence dans leurs propriétés de fichier
  (pas de pied de page, non pris en charge par cette bibliothèque) ; les documents Word (modèles DOCX) ne
  portent pas la mention.
- Protection : elle décourage la copie et la modification ; aucun système exécuté chez le client n'est
  inviolable. La valeur gardée en ligne (mises à jour, taux, relais) reste la meilleure protection.
