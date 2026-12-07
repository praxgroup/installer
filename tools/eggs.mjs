import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outputDir = path.join(root, 'eggs');
const checkOnly = process.argv.includes('--check');

const EGG_UUID = '8f3c6a52-1d7e-4b8a-9c2f-5e0d7a4b6c31';
const EXPORTED_AT = '2026-12-07T00:00:00+00:00';
const RAW_BASE = 'https://raw.githubusercontent.com/praxgroup/installer/main/eggs';
const RUNTIME_IMAGE = 'ghcr.io/parkervcp/yolks:debian';
const INSTALL_IMAGE = 'ghcr.io/parkervcp/installers:debian';

const installScript = `#!/bin/bash
set -euo pipefail
cd /mnt/server
RELEASE="https://github.com/praxgroup/installer/releases/latest/download"
if [ -n "\${PRAX_INSTALLER_VERSION:-}" ]; then
    RELEASE="https://github.com/praxgroup/installer/releases/download/v\${PRAX_INSTALLER_VERSION#v}"
fi
mkdir -p .prax/bin
echo "Téléchargement du programme Prax..."
curl -fsSL "$RELEASE/prax-linux-x64" -o .prax/bin/prax.part
EXPECTED="$(curl -fsSL "$RELEASE/prax-linux-x64.sha256" | cut -d ' ' -f 1)"
ACTUAL="$(sha256sum .prax/bin/prax.part | cut -d ' ' -f 1)"
if [ "$EXPECTED" != "$ACTUAL" ]; then
    rm -f .prax/bin/prax.part
    echo "Empreinte différente : le téléchargement est abîmé ou modifié. Rien n'a été installé." >&2
    exit 1
fi
mv .prax/bin/prax.part .prax/bin/prax
chmod +x .prax/bin/prax
echo "Programme Prax $(.prax/bin/prax version) prêt."
echo "La base s'installe au premier démarrage : remplis d'abord les variables de l'onglet Startup (base de données comprise)."
`;

const variables = [
    {
        name: "Jeton d'installation Prax",
        description: "Jeton créé dans ton espace client prax-studio.fr (Installer chez un hébergeur). Il sert une seule fois, dans l'heure. Laisse vide pour te connecter par un code affiché dans la console au premier démarrage.",
        env: 'PRAX_INSTALL_TOKEN',
        default: '',
        rules: ['nullable', 'string', 'max:128'],
    },
    {
        name: 'Nom du serveur',
        description: 'Nom affiché dans la liste des serveurs FiveM.',
        env: 'PRAX_SERVER_NAME',
        default: 'Mon serveur Prax',
        rules: ['required', 'string', 'max:64'],
    },
    {
        name: 'Clé de licence Cfx',
        description: 'Clé du serveur, sur portal.cfx.re. Elle commence par cfxk_. Vide : celle fournie par ton hébergeur, s\'il en donne une.',
        env: 'PRAX_CFX_LICENSE_KEY',
        default: '',
        rules: ['nullable', 'string', 'max:64'],
    },
    {
        name: 'Propriétaire du serveur',
        description: 'Ton identifiant en jeu, par exemple license:abc123… ou discord:123456789. Il reçoit tous les droits du staff.',
        env: 'PRAX_OWNERS',
        default: '',
        rules: ['required', 'string', 'max:255'],
    },
    {
        name: 'Nombre de places',
        description: 'Joueurs connectés en même temps, dans la limite de ta clé Cfx.',
        env: 'PRAX_MAX_CLIENTS',
        default: '48',
        rules: ['required', 'integer', 'between:1,2048'],
    },
    {
        name: 'Langue',
        description: 'Langue du serveur : fr ou en.',
        env: 'PRAX_LOCALE',
        default: 'fr',
        rules: ['required', 'string', 'in:fr,en'],
    },
    {
        name: 'Base de données : adresse',
        description: "Adresse de la base créée dans l'onglet Databases (Endpoint, sans le port).",
        env: 'PRAX_DB_HOST',
        default: '',
        rules: ['nullable', 'string', 'max:255'],
    },
    {
        name: 'Base de données : port',
        description: "Port de la base créée dans l'onglet Databases.",
        env: 'PRAX_DB_PORT',
        default: '3306',
        rules: ['required', 'integer', 'between:1,65535'],
    },
    {
        name: 'Base de données : nom',
        description: "Nom de la base créée dans l'onglet Databases.",
        env: 'PRAX_DB_NAME',
        default: '',
        rules: ['nullable', 'string', 'max:64'],
    },
    {
        name: 'Base de données : utilisateur',
        description: "Utilisateur de la base créée dans l'onglet Databases.",
        env: 'PRAX_DB_USER',
        default: '',
        rules: ['nullable', 'string', 'max:64'],
    },
    {
        name: 'Base de données : mot de passe',
        description: "Mot de passe de la base créée dans l'onglet Databases.",
        env: 'PRAX_DB_PASSWORD',
        default: '',
        rules: ['nullable', 'string', 'max:255'],
    },
    {
        name: 'txAdmin',
        description: 'Démarrer le serveur avec txAdmin (1, conseillé) ou directement (0).',
        env: 'PRAX_TXADMIN',
        default: '1',
        rules: ['required', 'boolean'],
    },
    {
        name: 'txAdmin : port',
        description: "Port de txAdmin : celui d'une seconde allocation du serveur, différent du port du jeu.",
        env: 'TXHOST_TXA_PORT',
        default: '40120',
        rules: ['required', 'integer', 'between:1,65535'],
        userEditable: false,
    },
    {
        name: 'txAdmin : compte',
        description: 'Nom du compte administrateur de txAdmin, créé au premier démarrage.',
        env: 'PRAX_TX_ADMIN_USER',
        default: 'admin',
        rules: ['required', 'string', 'regex:/^[A-Za-z0-9._-]{3,20}$/'],
    },
    {
        name: 'txAdmin : mot de passe',
        description: 'Mot de passe de ce compte, 12 caractères au moins. Utilisé seulement au premier démarrage.',
        env: 'PRAX_TX_ADMIN_PASSWORD',
        default: '',
        rules: ['nullable', 'string', 'min:12', 'max:128'],
    },
    {
        name: 'Mises à jour automatiques',
        description: 'La base se met à jour seule au redémarrage quand une version sort, avec sauvegarde et retour arrière (1), ou seulement à la demande (0).',
        env: 'PRAX_AUTO_UPDATE',
        default: '1',
        rules: ['required', 'boolean'],
    },
    {
        name: 'Canal des versions',
        description: 'release (stable), early (premium, en avance) ou beta. Retenu pour les mises à jour.',
        env: 'PRAX_CHANNEL',
        default: 'release',
        rules: ['required', 'string', 'in:release,early,beta,dev'],
    },
    {
        name: 'Version de FXServer',
        description: 'recommended (conseillé) ou latest.',
        env: 'PRAX_FXSERVER',
        default: 'recommended',
        rules: ['required', 'string', 'in:recommended,latest'],
    },
    {
        name: 'Version du programme Prax',
        description: 'Version de prax téléchargée à l\'installation, par exemple 0.5.0. Vide : la dernière.',
        env: 'PRAX_INSTALLER_VERSION',
        default: '',
        rules: ['nullable', 'string', 'regex:/^v?\\d+\\.\\d+\\.\\d+$/'],
        userViewable: false,
        userEditable: false,
    },
];

const startup = './.prax/bin/prax prepare && exec ./start.sh';
const description = "Base FiveM RP Prax Studio. L'installation télécharge le programme prax ; au premier démarrage, il installe la base, FXServer et txAdmin avec les variables du serveur, puis les tient à jour. Il faut une base de données (onglet Databases) et une licence Prax (prax-studio.fr).";

function common(format) {
    const files = '{}';
    return {
        name: 'Prax',
        author: 'contact@prax-studio.fr',
        description,
        features: null,
        docker_images: { 'Debian (yolks)': RUNTIME_IMAGE },
        file_denylist: [],
        startup,
        config: {
            files,
            startup: JSON.stringify({ done: 'succeeded. Welcome!' }),
            logs: '{}',
            stop: '^C',
        },
        scripts: {
            installation: {
                script: installScript,
                container: INSTALL_IMAGE,
                entrypoint: 'bash',
            },
        },
        variables: variables.map((variable, index) => {
            const base = {
                name: variable.name,
                description: variable.description,
                env_variable: variable.env,
                default_value: variable.default,
                user_viewable: variable.userViewable ?? true,
                user_editable: variable.userEditable ?? true,
            };
            if (format === 'pterodactyl') return { ...base, rules: variable.rules.join('|'), field_type: 'text' };
            return { ...base, rules: variable.rules, sort: index + 1 };
        }),
    };
}

function pterodactylEgg() {
    return { meta: { version: 'PTDL_v2', update_url: `${RAW_BASE}/egg-prax-pterodactyl.json` }, exported_at: EXPORTED_AT, ...common('pterodactyl') };
}

function pelicanEgg() {
    const { name, author, ...rest } = common('pelican');
    return { meta: { version: 'PLCN_v1', update_url: `${RAW_BASE}/egg-prax-pelican.json` }, exported_at: EXPORTED_AT, name, author, uuid: EGG_UUID, ...rest };
}

const outputs = {
    'egg-prax-pterodactyl.json': pterodactylEgg(),
    'egg-prax-pelican.json': pelicanEgg(),
};

let stale = 0;
fs.mkdirSync(outputDir, { recursive: true });
for (const [file, egg] of Object.entries(outputs)) {
    const target = path.join(outputDir, file);
    const content = JSON.stringify(egg, null, 4) + '\n';
    const current = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '';
    if (current === content) continue;
    if (checkOnly) {
        console.error(`eggs/${file} est en retard : lance node tools/eggs.mjs`);
        stale++;
        continue;
    }
    fs.writeFileSync(target, content);
    console.log(`eggs/${file} écrit`);
}
process.exit(stale > 0 ? 1 : 0);
