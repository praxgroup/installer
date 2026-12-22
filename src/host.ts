import fs from 'node:fs';
import path from 'node:path';
import { isBaseChannel } from './account.ts';
import type { BaseChannel } from './account.ts';
import { disableAuto, enableAuto, hasChildProcessPermission, hasRefreshPermission } from './auto.ts';
import { testAccess } from './database.ts';
import { runInstall } from './install.ts';
import { layoutOf } from './layout.ts';
import type { Layout } from './layout.ts';
import { writeLaunchScript } from './launch.ts';
import { InstallError, log } from './log.ts';
import { DEFAULT_TXADMIN_PORT, detectHost } from './platform.ts';
import { readCfgValue } from './servercfg.ts';
import { InstallState } from './state.ts';

export const PREPARE_USAGE = `prax prepare [--dir <dossier>] : prépare le serveur avant chaque démarrage chez un hébergeur (egg Pterodactyl ou Pelican)

  Au premier démarrage, il installe la base sans poser de question, avec les variables du serveur :
    PRAX_INSTALL_TOKEN       jeton de l'espace client (sinon : code à entrer sur le site, affiché dans la console)
    PRAX_SERVER_NAME, PRAX_CFX_LICENSE_KEY, PRAX_OWNERS, PRAX_MAX_CLIENTS, PRAX_LOCALE
    PRAX_DB_HOST, PRAX_DB_PORT, PRAX_DB_NAME, PRAX_DB_USER, PRAX_DB_PASSWORD   base créée dans l'onglet Databases
    PRAX_TXADMIN (1 ou 0), PRAX_TX_ADMIN_USER, PRAX_TX_ADMIN_PASSWORD, TXHOST_TXA_PORT
    PRAX_CHANNEL, PRAX_VERSION, PRAX_FXSERVER
  À chaque démarrage, il remet les ports de l'hébergeur dans server.cfg et start.sh,
  et branche ou retire la mise à jour automatique selon PRAX_AUTO_UPDATE (1 ou 0).
  L'egg lance ensuite start.sh.`;

const DATABASE_FALLBACKS: Record<string, string> = {
    PRAX_DB_HOST: 'TXHOST_DEFAULT_DBHOST',
    PRAX_DB_PORT: 'TXHOST_DEFAULT_DBPORT',
    PRAX_DB_NAME: 'TXHOST_DEFAULT_DBNAME',
    PRAX_DB_USER: 'TXHOST_DEFAULT_DBUSER',
    PRAX_DB_PASSWORD: 'TXHOST_DEFAULT_DBPASS',
    PRAX_CFX_LICENSE_KEY: 'TXHOST_DEFAULT_CFXKEY',
};

const TXADMIN_PROFILE_CONFIG = ['default', 'config.json'];
const ENDPOINT_KEYS = ['endpoint_add_tcp', 'endpoint_add_udp'];

function envOf(name: string): string | undefined {
    const value = process.env[name]?.trim();
    return value ? value : undefined;
}

function isEnabled(name: string, fallback: boolean): boolean {
    const value = envOf(name);
    if (value === undefined) return fallback;
    return /^(1|true|on|o|oui|y|yes)$/i.test(value);
}

function clearEmptyAnswers(): void {
    for (const [name, value] of Object.entries(process.env)) {
        if (name.startsWith('PRAX_') && (value ?? '').trim() === '') delete process.env[name];
    }
}

function applyHostDefaults(): void {
    for (const [name, fallback] of Object.entries(DATABASE_FALLBACKS)) {
        if (envOf(name) === undefined && envOf(fallback) !== undefined) process.env[name] = envOf(fallback);
    }
}

function txAdminPortOf(): number {
    const value = Number(envOf('TXHOST_TXA_PORT') ?? DEFAULT_TXADMIN_PORT);
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new InstallError(`Port txAdmin invalide : ${envOf('TXHOST_TXA_PORT')}`);
    return value;
}

function channelOf(): BaseChannel | undefined {
    const value = envOf('PRAX_CHANNEL');
    if (value === undefined) return undefined;
    if (!isBaseChannel(value)) throw new InstallError(`Canal inconnu dans PRAX_CHANNEL : ${value}`, 'Utilise release, early, beta, dev ou communication.');
    return value;
}

function missingVariables(withTxAdmin: boolean): string[] {
    const required = ['PRAX_CFX_LICENSE_KEY', 'PRAX_OWNERS', 'PRAX_DB_HOST', 'PRAX_DB_NAME', 'PRAX_DB_USER'];
    if (withTxAdmin) required.push('PRAX_TX_ADMIN_PASSWORD');
    return required.filter((name) => envOf(name) === undefined);
}

async function checkDatabaseFirst(): Promise<void> {
    log.step('Base de données de l\'hébergeur');
    const access = {
        host: envOf('PRAX_DB_HOST') as string,
        port: Number(envOf('PRAX_DB_PORT') ?? 3306),
        database: envOf('PRAX_DB_NAME') as string,
        user: envOf('PRAX_DB_USER') as string,
        password: envOf('PRAX_DB_PASSWORD') ?? '',
    };
    try {
        const { version } = await testAccess(access);
        log.ok(`Connexion réussie (${version})`);
    } catch (error) {
        throw new InstallError(
            `Connexion impossible à la base ${access.database} sur ${access.host}:${access.port} : ${(error as Error).message}`,
            'Vérifie les variables PRAX_DB_* avec les informations de l\'onglet Databases, puis redémarre le serveur. Le jeton d\'installation n\'a pas été utilisé.',
        );
    }
}

function withHostEndpoints(cfg: string, port: number): string {
    const newline = cfg.includes('\r\n') ? '\r\n' : '\n';
    return cfg
        .split(/\r?\n/)
        .map((line) => {
            const key = ENDPOINT_KEYS.find((candidate) => line.trim().startsWith(`${candidate} `));
            return key ? `${key} "0.0.0.0:${port}"` : line;
        })
        .join(newline);
}

function syncServerCfg(layout: Layout, port: number): void {
    const cfg = fs.readFileSync(layout.serverCfg, 'utf8');
    const synced = withHostEndpoints(cfg, port);
    if (synced === cfg) return;
    fs.writeFileSync(layout.serverCfg, synced, { mode: 0o600 });
    log.ok(`server.cfg : port de jeu de l'hébergeur (${port})`);
}

function syncTxAdminProfile(layout: Layout): void {
    const file = path.join(layout.txData, ...TXADMIN_PROFILE_CONFIG);
    if (!fs.existsSync(file)) return;
    const profile = JSON.parse(fs.readFileSync(file, 'utf8')) as { server?: { dataPath?: string } };
    if (!profile.server || profile.server.dataPath === layout.data) return;
    profile.server.dataPath = layout.data;
    fs.writeFileSync(file, JSON.stringify(profile, null, 4) + '\n', { mode: 0o600 });
    log.ok('Profil txAdmin : dossier du serveur remis à jour');
}

function syncAutoUpdate(layout: Layout, praxVersion: string): void {
    const state = new InstallState(layout.state);
    const wanted = isEnabled('PRAX_AUTO_UPDATE', true);
    if (wanted) {
        const cfg = fs.readFileSync(layout.serverCfg, 'utf8');
        const recorded = state.details('auto');
        if (state.isDone('auto') && recorded.prax === praxVersion && hasChildProcessPermission(cfg) && hasRefreshPermission(cfg)) return;
        enableAuto(layout.root, praxVersion);
    } else if (state.isDone('auto')) {
        disableAuto(layout.root);
    }
}

export async function runPrepare(dir: string, praxVersion: string): Promise<void> {
    clearEmptyAnswers();
    applyHostDefaults();
    const layout = layoutOf(dir);
    const host = detectHost(null);
    const withTxAdmin = isEnabled('PRAX_TXADMIN', true);
    const txAdminPort = txAdminPortOf();
    const state = new InstallState(layout.state);

    if (!state.isDone('servercfg') || !fs.existsSync(layout.serverCfg)) {
        log.title('Premier démarrage : installation de la base Prax');
        const missing = missingVariables(withTxAdmin);
        if (missing.length > 0) {
            throw new InstallError(
                `Variables à remplir avant le premier démarrage : ${missing.join(', ')}`,
                'Crée une base dans l\'onglet Databases du serveur, reporte ses informations dans l\'onglet Startup, puis redémarre.',
            );
        }
        if (withTxAdmin && txAdminPort === host.gamePort) {
            throw new InstallError('Le port de txAdmin est le même que celui du jeu.', 'Ajoute une seconde allocation au serveur et mets son port dans TXHOST_TXA_PORT.');
        }
        await checkDatabaseFirst();
        process.env.PRAX_DB_MODE ??= 'existing';
        await runInstall({
            dir,
            from: undefined,
            answersFile: undefined,
            interactive: false,
            fxChannel: envOf('PRAX_FXSERVER') === 'latest' ? 'latest' : 'recommended',
            withTxAdmin,
            reconfigure: false,
            gamePort: null,
            txAdminPort,
            licenseFile: undefined,
            mariadbFrom: undefined,
            site: envOf('PRAX_SITE'),
            installToken: envOf('PRAX_INSTALL_TOKEN'),
            version: envOf('PRAX_VERSION'),
            channel: channelOf(),
        });
    } else {
        const cfg = fs.readFileSync(layout.serverCfg, 'utf8');
        const version = state.details('base').version;
        log.title(version ? `Base Prax ${version} : préparation du démarrage` : 'Base Prax : préparation du démarrage');
        if (!(readCfgValue(cfg, 'set px:license') ?? '').trim()) log.warn('server.cfg n\'a pas de licence Prax (px:license) : la base ne démarrera pas.');
    }

    syncServerCfg(layout, host.gamePort);
    if (withTxAdmin) syncTxAdminProfile(layout);
    syncAutoUpdate(layout, praxVersion);
    writeLaunchScript(layout, {
        target: host.target,
        withTxAdmin,
        txAdminPort,
        forcedGamePort: host.gamePort,
        preStart: [],
    });
    if (withTxAdmin) log.info(`txAdmin : port ${txAdminPort}, avec le compte ${envOf('PRAX_TX_ADMIN_USER') ?? 'admin'}.`);
    log.ok(`Démarrage de FXServer sur le port ${host.gamePort}`);
}
