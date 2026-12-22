# Programme d'installation Prax

`prax` installe et configure la base FiveM de Prax Studio, sur Windows et sur Linux x64 : FXServer, base de données, `server.cfg` et txAdmin déjà réglé pour la base. Son code est public pour que les acheteurs et les hébergeurs puissent relire ce qu'il fait.

Ce dépôt ne contient aucun fichier de la base : celle-ci est téléchargée depuis le compte client de l'acheteur, pour sa licence.

## Installer

Windows (PowerShell) :

```powershell
irm https://prax-studio.fr/install.ps1 | iex
```

Linux x64 :

```sh
curl -fsSL https://prax-studio.fr/install.sh | sh
```

Les deux scripts téléchargent la dernière version publiée ici, vérifient son empreinte SHA-256, puis lancent `prax install`.

macOS : Cfx ne publie pas FXServer pour Mac. Il faut passer par l'image Docker.

## Commandes

| Commande | Rôle |
|---|---|
| `prax install` | se connecte au compte client (code à entrer sur prax-studio.fr, ou jeton `--token` / `PRAX_INSTALL_TOKEN`), télécharge la base et installe FXServer, la base de données, `server.cfg` et txAdmin |
| `prax update` | met la base à jour : dernière version du canal retenu à l'installation (`--version`, `--channel` pour en changer : `release`, `early`, `beta`, `dev` ou `communication`, ce dernier réservé au serveur des créateurs de Prax), seuls les fichiers changés sont téléchargés, avec sauvegarde, puis redémarrage et vérification du serveur |
| `prax update --rollback` | revient à la version d'avant la dernière mise à jour (fichiers ; `--database` remet aussi la base, serveur arrêté) |
| `prax auto on` / `off` / `status` | mise à jour automatique : la base lance `prax` quand elle veut se mettre à jour (voir plus bas) |
| `prax addons` | addons installés, addons affectés au serveur dans l'espace client et ce que la prochaine synchro changera |
| `prax addons sync` | installe, met à jour et retire les addons pour suivre l'espace client, sans redémarrer le serveur (voir plus bas) |
| `prax doctor` | cherche ce qui empêche le serveur de démarrer, réglages de `pconfig` compris |
| `prax config get [chemin]` | valeur d'un réglage, sa valeur par défaut, son type et son aide ; sans chemin, la liste des réglages |
| `prax config set <chemin> <valeur>` | modifie un réglage dans `pconfig`, après l'avoir vérifié avec le schéma de la base |
| `prax config unset <chemin>` | remet un réglage à sa valeur par défaut |
| `prax config check` | vérifie tous les réglages de `pconfig`, avec les mêmes messages que la base au démarrage |
| `prax version` | affiche la version |

`prax config` n'écrit jamais dans `pcore` : les réglages vont dans `pconfig`, qu'une mise à jour ne touche pas. Un chemin s'écrit comme en Lua (`Garage.transferFee`, `Garage.garages["Pillbox Hill"].label`, `Garage.defaultColors[2]`), une valeur aussi (`750`, `true`, `"texte"` ou `texte`, `vec3(1, 2, 3)` ou `1, 2, 3`, `{ label = "Garage" }`). Modifier un élément d'une liste écrit la liste entière dans `pconfig`, car une liste y est toujours remplacée en entier. Les commentaires d'un fichier de `pconfig` ne sont pas gardés quand `prax config` le réécrit : l'ancien fichier est copié en `.bak`.

## Ce que fait `prax update`

- **Connexion** : il signe une demande avec la licence de `server.cfg` (`px:license` et `px:license_secret`), sans code à entrer. Sans licence dans `server.cfg`, il passe par un jeton (`--token`) ou un code, comme `prax install`.
- **Vérification** : avant de toucher à quoi que ce soit, il lance les contrôles de `prax doctor` et vérifie l'espace disque (téléchargement, sauvegarde et 512 Mo de marge). FXServer ou `server.cfg` absent, ou disque trop plein : la mise à jour s'arrête là. Les autres problèmes sont affichés, puis elle continue (`--no-doctor` pour sauter la vérification). Après l'installation, les réglages de `pconfig` sont relus avec le schéma de la nouvelle version.
- **Sauvegarde** : avant d'écrire, il copie les fichiers remplacés ou retirés dans `.prax/backups/<date>_<version>/` et exporte la base de données (`--no-db-backup` pour le sauter). Les 5 dernières sauvegardes sont gardées.
- **Fichiers** : seuls les fichiers changés sont téléchargés, chacun vérifié par son empreinte. `pconfig`, `server.cfg`, txAdmin et les addons (`resources/[prax-addons]`) ne sont jamais touchés. Les fichiers retirés de la base sont supprimés.
- **Redémarrage** (`--no-restart` pour le sauter) : sous txAdmin, qui coupe RCON, il arrête le serveur de jeu et txAdmin le relance ; sinon il passe par RCON puis le script de démarrage. Il attend ensuite que la base ait fini de démarrer (licence vérifiée), 2 minutes au plus, et propose `--rollback` sinon.
- **Addons** : une fois la base à jour, il refait une synchro des addons (`prax addons sync`). Un échec de cette synchro est signalé mais n'annule pas la mise à jour.

## Mise à jour automatique (`prax auto on`)

C'est la base elle-même qui lance `prax` quand elle veut se mettre à jour : rien ne tourne en plus sur la machine. `prax auto on` prépare ce lancement :

- il copie `prax` dans `.prax/bin/` et indique son emplacement à la base (`pcore/cache/updater.json`) ;
- il ajoute `add_unsafe_child_process_permission pcore` à `server.cfg` (ancien fichier en `server.cfg.bak`) : sans cette ligne, FXServer interdit à une ressource de lancer un programme ;
- il ajoute aussi `add_ace resource.pcore command.refresh allow`, pour que la base voie un nouvel addon sans redémarrage. FXServer lit ces deux lignes au démarrage seulement, donc il faut redémarrer le serveur une fois.

Ensuite :

- La base demande une mise à jour au démarrage du serveur si une nouvelle version est sortie et que personne n'est connecté. Pour une version marquée urgente par Prax, elle la demande tout de suite, après un compte à rebours annoncé en jeu si des joueurs sont là. Réglages : `Config.Updates` ; commande en jeu `/pxupdate status | now | cancel`.
- `prax` fait alors un `prax update` complet (sauvegarde, export de la base, fichiers, redémarrage). Si la base ne démarre pas dans les 2 minutes, il revient seul à la version d'avant, et la base ne redemande plus cette version.
- Quand un addon est affecté au serveur, désactivé ou retiré dans l'espace client, la base demande une synchro des addons (`pcore/cache/addons-request.json`) : `prax` la fait sans redémarrer le serveur. Si une mise à jour de la base est demandée en même temps, elle passe d'abord, et la synchro suit.
- Journal : `.prax/auto.log`. `prax auto status` montre l'état, la dernière mise à jour automatique et la fin du journal. `prax auto off` retire tout.
- Il faut la licence dans `server.cfg` (`px:license`, `px:license_secret`) : sans elle, `prax` ne peut pas se connecter au site.
- Après une nouvelle version de `prax`, relancer `prax auto on` pour que la base l'utilise.

## Addons (`prax addons sync`)

Les addons achetés dans la boutique de l'espace client (scripts, mappings, packs de vêtements, d'armes ou de véhicules) sont affectés à un serveur, c'est-à-dire à une licence. `prax addons sync` :

- se connecte avec la licence de `server.cfg` (`px:license`, `px:license_secret`) et demande au site la liste des addons de ce serveur ;
- installe ou met à jour chacun d'eux dans `resources/[prax-addons]/<ressource>/`, avec les mêmes vérifications que la base (empreinte de chaque fichier, seuls les fichiers changés sont téléchargés). La liste des fichiers posés est gardée dans `.prax/addons/<addon>.json` ;
- refuse un addon qui demande une base plus récente que celle installée (`prax update` d'abord), ou qui voudrait écrire hors de ses ressources : les autres addons continuent ;
- retire un addon qui n'est plus affecté au serveur : seuls les fichiers qu'il avait posés sont supprimés, puis les dossiers devenus vides. Un fichier ajouté à la main dans son dossier reste en place ;
- écrit pour la base `pcore/cache/addons.json` (addons posés, activés ou non) et `pcore/cache/addons-result.json` (installés, mis à jour, retirés, erreurs). La base démarre alors les ressources des addons activés et arrête les autres, sans redémarrage si `prax auto on` a été fait.

Un addon désactivé dans l'espace client reste sur le disque, mais la base ne démarre pas ses ressources. `prax addons` montre ce qui est installé, ce que veut l'espace client et le résultat de la dernière synchro.

## Ce que fait `prax install` sur la machine

- **Base de données** (`dbMode`) :
  - `install`, par défaut quand rien n'écoute sur le port 3306. Sous Windows, il prend la dernière version LTS de MariaDB pour Windows, en zip, sur `downloads.mariadb.org`, et vérifie son empreinte. MariaDB est installé dans le dossier du serveur (`mariadb/`), sans rien installer dans Windows et sans droits administrateur. Il n'écoute que sur 127.0.0.1, son compte `root` reçoit un mot de passe aléatoire, et `start.bat` le lance avant FXServer, sans fenêtre : fermer une fenêtre ne coupe donc plus la base. `start-mariadb.bat` relance MariaDB seul s'il s'est arrêté, sans toucher à FXServer. `--mariadb-from <dossier>` utilise un MariaDB déjà extrait au lieu de le télécharger. Sous Linux, il installe le paquet `mariadb-server` (apt, dnf ou yum, avec les droits root) et crée la base par la socket de `root`.
  - `create` : crée la base dans un MariaDB existant, avec son compte administrateur.
  - `existing` : une base déjà créée, par exemple chez un hébergeur. C'est le choix par défaut dans un conteneur.
  
  Dans tous les cas, la base reçoit deux utilisateurs à elle (`<base>_server` et `<base>_readonly`), et l'installeur ne modifie jamais un utilisateur qu'il n'a pas créé.
- **Pare-feu** (`openFirewall`, `openTxAdminPort`) : il ouvre le port du jeu (TCP et UDP), et celui de txAdmin seulement si on le demande. Ça passe par une règle `netsh` sous Windows, et par `ufw` ou `firewalld` sous Linux. Sans droits administrateur, il affiche les commandes exactes à lancer et ne change rien.
- **Démarrage automatique** (`autostart`) :
  - Windows en administrateur : une tâche planifiée au démarrage de la machine ;
  - Windows sans droits : un lanceur dans le dossier Démarrage de la session ;
  - Linux en root : un service systemd `prax-<dossier>`, lancé avec le compte qui a utilisé `sudo`.
- **Premier lancement** (`startNow`) : il démarre le serveur et attend qu'il réponde sur `info.json` avec pcore et pguard démarrés, pendant 5 minutes au plus.

Dans Pterodactyl et Docker, il ne touche ni au pare-feu, ni au démarrage, ni à la base : c'est le panel ou le `docker-compose.yml` qui s'en charge.

Une installation sans questions (hébergeurs, Docker) passe par un fichier de réponses (`--answers`, modèle dans `answers.example.json`) ou par des variables d'environnement `PRAX_*` (`PRAX_DB_HOST`, `PRAX_CFX_LICENSE_KEY`…), avec `--yes`.

## Pterodactyl et Pelican

Deux eggs à importer, dans `eggs/` : [`egg-prax-pterodactyl.json`](eggs/egg-prax-pterodactyl.json) (Pterodactyl, format `PTDL_v2`) et [`egg-prax-pelican.json`](eggs/egg-prax-pelican.json) (Pelican, format `PLCN_v1`, avec son adresse de mise à jour). Ils sont générés par `node tools/eggs.mjs` ; `--check` échoue s'ils sont en retard (lancé par GitHub Actions).

- **Installation** (image `ghcr.io/parkervcp/installers:debian`) : le script télécharge seulement `prax` dans `.prax/bin/prax` et vérifie son empreinte. `PRAX_INSTALLER_VERSION` fixe une version, sinon c'est la dernière. Réinstaller le serveur depuis le panel met donc `prax` à jour, sans toucher à la base.
- **Démarrage** (image `ghcr.io/parkervcp/yolks:debian`) : `./.prax/bin/prax prepare && exec ./start.sh`.
  - Au premier démarrage, `prax prepare` vérifie les variables et la connexion à la base de données, puis installe la base, FXServer, `server.cfg` et txAdmin sans questions. Le jeton est donc utilisé seulement quand la base répond et que FXServer est en place.
  - À chaque démarrage, il remet le port de l'allocation dans `server.cfg` et `start.sh`, le dossier du serveur dans le profil txAdmin, et branche la mise à jour automatique (`PRAX_AUTO_UPDATE`).
- **Base de données** : celle de l'onglet Databases, reportée dans les variables `PRAX_DB_*`. Les variables `TXHOST_DEFAULT_DB*` et `TXHOST_DEFAULT_CFXKEY` d'un hébergeur servent quand les variables Prax sont vides.
- **Ports** : l'allocation par défaut pour le jeu, une seconde pour txAdmin (`TXHOST_TXA_PORT`, réglée par l'administrateur du panel).
- **Arrêt** : `^C`, transmis à FXServer par `tini`.

## Adresses contactées

| Adresse | Pourquoi |
|---|---|
| `changelogs-live.fivem.net` | connaître la version recommandée de FXServer |
| `cfx-downloads.akamaized.net`, `runtime.fivem.net` | télécharger FXServer (nouvelle et ancienne adresse de Cfx) |
| `downloads.mariadb.org` | sous Windows, en mode `install` : version LTS de MariaDB et son archive |
| `github.com/praxgroup/installer` | télécharger le programme lui-même |
| `prax-studio.fr` | connexion au compte client, licence, liste des versions, téléchargement de la base et des addons |

Les secrets (clé de licence, mots de passe de la base, clé Cfx) ne quittent jamais la machine, sauf la licence envoyée à l'API Prax.

## Développement

```sh
npm ci
npm run setup
node src/main.ts install --from <dossier build/<version>>
npm run check
npm run audit
```

`npm run setup` installe les hooks git : l'audit tourne à chaque commit et à chaque push. Il refuse tout fichier de la base, tout secret, toute adresse IP publique et tout commentaire dans le code.

Les versions sont publiées par GitHub Actions à chaque tag `vX.Y.Z` : exécutables compilés avec Bun et leurs empreintes.

## Licence

Tous droits réservés (voir [LICENSE](LICENSE)). Le code est public pour être relu. On peut lancer le programme pour installer la base Prax, et un hébergeur peut proposer l'installation à ses clients sans la modifier. Tout autre usage demande l'accord écrit de Prax Studio.
