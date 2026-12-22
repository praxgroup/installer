import fs from 'node:fs';
import path from 'node:path';
import { addonFiles, applySiteManifest, connectWithLicense, fetchAddonManifest, fetchWantedAddons, resolveSite } from './account.ts';
import type { SiteSession } from './account.ts';
import { layoutOf } from './layout.ts';
import type { Layout } from './layout.ts';
import { InstallError, log } from './log.ts';
import { ADDONS_FOLDER, checkManifest, destinationOf, isAddonPath } from './manifest.ts';
import type { ManifestFile, ManifestPack } from './manifest.ts';
import { readCfgValue } from './servercfg.ts';
import { InstallState, readPrivateJson, writePrivateJson } from './state.ts';
import { compareVersions, savedManifestPath } from './update.ts';

export const ADDONS_USAGE = `prax addons [sync] [--dir <dossier>] : addons achetés dans l'espace client pour ce serveur

  (rien)   addons installés, état voulu par l'espace client et ce que la prochaine synchro changera
  sync     installe, met à jour et retire les addons pour suivre l'espace client, sans redémarrer le serveur :
           la base démarre les nouvelles ressources et arrête celles des addons retirés ou désactivés.

La connexion passe par la licence de server.cfg (px:license et px:license_secret).
Les addons sont posés dans resources/${ADDONS_FOLDER} : une mise à jour de la base n'y touche jamais.
Avec prax auto on, la base lance la synchro elle-même quand un achat est affecté au serveur.`;

type AddonManifest = {
    format: 1;
    kind: 'addon';
    id: string;
    version: string;
    minBase: string;
    resources: string[];
    createdAt: string;
    files: ManifestFile[];
    packs?: ManifestPack[];
};

type WantedAddon = { id: string; name: string; version: string; enabled: boolean; minBase: string; resources: string[] };

type InstalledAddon = { format: 1; id: string; name: string; enabled: boolean; installedAt: string; manifest: AddonManifest };

export type AddonsResult = {
    ok: boolean;
    at: string;
    installed: string[];
    updated: string[];
    removed: string[];
    errors: { id: string; message: string }[];
};

export type AddonsSyncOptions = { session?: SiteSession; site?: string };

const ADDON_ID = /^[a-z0-9][a-z0-9-]{1,39}$/;
const RESOURCE_NAME = /^p[a-z0-9_]{2,40}$/;
const ADDON_VERSION = /^\d+\.\d+\.\d+$/;
const STATE_DIR = 'addons';
const CORE_CACHE = ['pcore', 'cache'];
const LIST_FILE = 'addons.json';
const RESULT_FILE = 'addons-result.json';
const REQUEST_FILE = 'addons-request.json';
const SESSION_MARGIN_MS = 10 * 60 * 1000;
const SYNC_ERROR_ID = '*';
const MESSAGE_LIMIT = 300;

function cacheFile(layout: Layout, name: string): string {
    return path.join(layout.resources, ...CORE_CACHE, name);
}

export function addonsRequestFile(layout: Layout): string {
    return cacheFile(layout, REQUEST_FILE);
}

function stateDir(layout: Layout): string {
    return path.join(layout.praxDir, STATE_DIR);
}

function stateFile(layout: Layout, id: string): string {
    return path.join(stateDir(layout), `${id}.json`);
}

function writeJson(file: string, value: unknown): void {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(value) + '\n');
}

function readJson<T>(file: string): T | null {
    try {
        const raw = fs.readFileSync(file, 'utf8').trim();
        return raw ? (JSON.parse(raw) as T) : null;
    } catch {
        return null;
    }
}

function messageOf(error: unknown): string {
    if (error instanceof InstallError) return error.hint ? `${error.message} ${error.hint}` : error.message;
    return (error as Error).message ?? String(error);
}

function failureOf(name: string, error: unknown): string {
    const message = messageOf(error);
    return message.startsWith(name) ? message : `${name} : ${message}`;
}

function requireBaseVersion(layout: Layout): string {
    const state = new InstallState(layout.state);
    if (!state.isDone('base')) throw new InstallError(`Aucune base Prax installée par prax dans ${layout.root}.`, 'Indique le dossier du serveur avec --dir, ou installe-la avec prax install.');
    return state.details('base').version ?? '0.0.0';
}

function checkAddonManifest(raw: unknown, origin: string): AddonManifest {
    const manifest = checkManifest(raw, origin) as unknown as AddonManifest;
    if (manifest.kind !== 'addon' || typeof manifest.id !== 'string' || !ADDON_ID.test(manifest.id)) throw new InstallError(`Manifeste d'addon invalide : ${origin}.`);
    if (typeof manifest.version !== 'string' || !ADDON_VERSION.test(manifest.version)) throw new InstallError(`Version d'addon invalide : ${origin}.`);
    if (typeof manifest.minBase !== 'string' || !ADDON_VERSION.test(manifest.minBase)) throw new InstallError(`Version de base demandée invalide : ${origin}.`);
    if (!Array.isArray(manifest.resources) || manifest.resources.length === 0 || !manifest.resources.every((name) => typeof name === 'string' && RESOURCE_NAME.test(name))) {
        throw new InstallError(`Ressources invalides dans le manifeste : ${origin}.`);
    }
    for (const entry of manifest.files) {
        const parts = entry.path.split('/');
        if (parts.length < 3 || parts[0] !== ADDONS_FOLDER || !manifest.resources.includes(parts[1] ?? '')) {
            throw new InstallError(`Chemin hors des ressources de l'addon refusé : ${entry.path}`);
        }
        entry.preserve = entry.preserve === true;
    }
    return manifest;
}

function readWanted(raw: unknown[], errors: AddonsResult['errors']): { wanted: WantedAddon[]; mentioned: Set<string> } {
    const wanted: WantedAddon[] = [];
    const mentioned = new Set<string>();
    for (const item of raw) {
        const entry = (item ?? {}) as Partial<WantedAddon>;
        const id = typeof entry.id === 'string' ? entry.id : '';
        if (!ADDON_ID.test(id)) {
            errors.push({ id: String(entry.id ?? ''), message: 'Identifiant d\'addon illisible dans la réponse du site.' });
            continue;
        }
        mentioned.add(id);
        if (typeof entry.version !== 'string' || !ADDON_VERSION.test(entry.version) || typeof entry.minBase !== 'string' || !ADDON_VERSION.test(entry.minBase)) {
            errors.push({ id, message: 'Version illisible dans la réponse du site : addon laissé tel quel.' });
            continue;
        }
        const resources = Array.isArray(entry.resources) ? entry.resources.filter((name): name is string => typeof name === 'string') : [];
        wanted.push({ id, name: typeof entry.name === 'string' && entry.name ? entry.name : id, version: entry.version, enabled: entry.enabled !== false, minBase: entry.minBase, resources });
    }
    return { wanted, mentioned };
}

function readInstalled(layout: Layout): Map<string, InstalledAddon> {
    const installed = new Map<string, InstalledAddon>();
    const dir = stateDir(layout);
    if (!fs.existsSync(dir)) return installed;
    for (const name of fs.readdirSync(dir).sort()) {
        const id = name.replace(/\.json$/, '');
        if (!name.endsWith('.json') || !ADDON_ID.test(id)) continue;
        try {
            const record = readPrivateJson<InstalledAddon>(path.join(dir, name));
            if (!record || record.format !== 1 || record.id !== id) throw new Error('format inconnu');
            record.manifest = checkAddonManifest(record.manifest, `.prax/${STATE_DIR}/${name}`);
            if (record.manifest.id !== id) throw new Error('identifiant différent');
            installed.set(id, record);
        } catch (error) {
            log.warn(`État de l'addon ${id} illisible (${messageOf(error)}) : fichier .prax/${STATE_DIR}/${name} ignoré.`);
        }
    }
    return installed;
}

function saveInstalled(layout: Layout, record: InstalledAddon): void {
    writePrivateJson(stateFile(layout, record.id), record);
}

function baseResources(layout: Layout): Set<string> {
    const manifest = readJson<{ files?: { path?: unknown }[] }>(savedManifestPath(layout));
    const names = new Set<string>();
    for (const entry of manifest?.files ?? []) {
        if (typeof entry.path !== 'string' || !entry.path.includes('/')) continue;
        for (const part of entry.path.split('/').slice(0, -1)) {
            if (!part.startsWith('[')) {
                names.add(part);
                break;
            }
        }
    }
    return names;
}

function removeEmptyParents(layout: Layout, file: string): void {
    const root = path.join(layout.resources, ADDONS_FOLDER);
    let dir = path.dirname(file);
    while (dir.startsWith(root + path.sep)) {
        try {
            if (fs.readdirSync(dir).length > 0) return;
            fs.rmdirSync(dir);
        } catch {
            return;
        }
        dir = path.dirname(dir);
    }
}

function deleteFiles(layout: Layout, files: ManifestFile[], keep: Set<string>): number {
    let deleted = 0;
    for (const entry of files) {
        if (!isAddonPath(entry.path) || keep.has(entry.path)) continue;
        const destination = destinationOf(layout, entry.path);
        if (!fs.existsSync(destination)) continue;
        fs.rmSync(destination, { force: true });
        deleted++;
        removeEmptyParents(layout, destination);
    }
    return deleted;
}

function pathsOf(addons: Iterable<InstalledAddon>, except: string): Set<string> {
    const paths = new Set<string>();
    for (const addon of addons) {
        if (addon.id === except) continue;
        for (const entry of addon.manifest.files) paths.add(entry.path);
    }
    return paths;
}

function filesMissing(layout: Layout, manifest: AddonManifest): boolean {
    return manifest.files.some((entry) => !fs.existsSync(destinationOf(layout, entry.path)));
}

function writeAddonsList(layout: Layout, installed: Map<string, InstalledAddon>): void {
    const addons = [...installed.values()].map((addon) => ({ id: addon.id, version: addon.manifest.version, enabled: addon.enabled, resources: addon.manifest.resources }));
    writeJson(cacheFile(layout, LIST_FILE), { updatedAt: new Date().toISOString(), addons });
}

function writeResult(layout: Layout, result: AddonsResult): void {
    writeJson(cacheFile(layout, RESULT_FILE), result);
}

function sessionStillValid(session: SiteSession | undefined): session is SiteSession {
    return Boolean(session && session.expiresAt * 1000 > Date.now() + SESSION_MARGIN_MS);
}

async function connectServer(layout: Layout, options: AddonsSyncOptions): Promise<SiteSession> {
    if (sessionStillValid(options.session)) return options.session;
    if (!fs.existsSync(layout.serverCfg)) throw new InstallError(`server.cfg introuvable dans ${layout.data}.`, 'Indique le dossier du serveur avec --dir.');
    const cfg = fs.readFileSync(layout.serverCfg, 'utf8');
    const key = (readCfgValue(cfg, 'set px:license') ?? '').trim().toUpperCase();
    const secret = (readCfgValue(cfg, 'set px:license_secret') ?? '').trim();
    if (!key || !secret) throw new InstallError('Pas de licence dans server.cfg (px:license et px:license_secret) : impossible de savoir quels addons sont affectés à ce serveur.', 'Ajoute la licence à server.cfg, puis relance prax addons sync.');
    return connectWithLicense(resolveSite(options.site), key, secret);
}

function claimedResources(installed: Map<string, InstalledAddon>, except: string): Map<string, string> {
    const owners = new Map<string, string>();
    for (const addon of installed.values()) {
        if (addon.id === except) continue;
        for (const name of addon.manifest.resources) owners.set(name, addon.id);
    }
    return owners;
}

async function installAddon(layout: Layout, session: SiteSession, wanted: WantedAddon, baseVersion: string, installed: Map<string, InstalledAddon>, result: AddonsResult): Promise<void> {
    const current = installed.get(wanted.id);
    const label = `${wanted.name} ${wanted.version}`;
    if (current && current.manifest.version === wanted.version && !filesMissing(layout, current.manifest)) {
        if (current.enabled !== wanted.enabled || current.name !== wanted.name) {
            current.enabled = wanted.enabled;
            current.name = wanted.name;
            saveInstalled(layout, current);
        }
        log.skip(`${label} déjà à jour${wanted.enabled ? '' : ' (désactivé)'}`);
        return;
    }
    if (compareVersions(wanted.minBase, baseVersion) > 0) {
        throw new InstallError(`${label} demande la base ${wanted.minBase} ou plus récente (installée : ${baseVersion}).`, current ? `La ${current.manifest.version} reste en place : mets la base à jour avec prax update.` : 'Mets la base à jour avec prax update.');
    }
    const manifest = checkAddonManifest(await fetchAddonManifest(session, wanted.id, wanted.version), `addon ${wanted.id} ${wanted.version}`);
    if (manifest.id !== wanted.id || manifest.version !== wanted.version) throw new InstallError(`Le site a renvoyé ${manifest.id} ${manifest.version} au lieu de ${wanted.id} ${wanted.version}.`);
    if (compareVersions(manifest.minBase, baseVersion) > 0) {
        throw new InstallError(`${label} demande la base ${manifest.minBase} ou plus récente (installée : ${baseVersion}).`, 'Mets la base à jour avec prax update.');
    }
    const owners = claimedResources(installed, wanted.id);
    const base = baseResources(layout);
    for (const name of manifest.resources) {
        if (base.has(name)) throw new InstallError(`La ressource ${name} de ${label} porte le nom d'une ressource de la base : addon refusé.`, 'Préviens Prax Studio.');
        const owner = owners.get(name);
        if (owner) throw new InstallError(`La ressource ${name} de ${label} est déjà installée par l'addon ${owner} : addon refusé.`, 'Préviens Prax Studio.');
    }

    if (!current) log.step(label);
    else if (current.manifest.version === wanted.version) log.step(`${label} : fichiers manquants remis`);
    else log.step(`${wanted.name} : ${current.manifest.version} → ${wanted.version}`);
    await applySiteManifest(layout, session, manifest, addonFiles(wanted.id, `Addon ${label}`));
    if (current) {
        const kept = new Set(manifest.files.map((entry) => entry.path));
        const stale = current.manifest.files.filter((entry) => !entry.preserve && !kept.has(entry.path));
        const deleted = deleteFiles(layout, stale, pathsOf(installed.values(), wanted.id));
        if (deleted > 0) log.ok(`${deleted} fichier(s) retiré(s) de l'addon supprimé(s)`);
    }
    const record: InstalledAddon = { format: 1, id: wanted.id, name: wanted.name, enabled: wanted.enabled, installedAt: new Date().toISOString(), manifest };
    saveInstalled(layout, record);
    installed.set(wanted.id, record);
    if (current) {
        if (current.manifest.version !== wanted.version) result.updated.push(wanted.id);
    } else {
        result.installed.push(wanted.id);
    }
    log.ok(`${label} posé dans resources/${ADDONS_FOLDER} : ${manifest.resources.join(', ')}${wanted.enabled ? '' : ' (désactivé)'}`);
}

function uninstallAddon(layout: Layout, addon: InstalledAddon, installed: Map<string, InstalledAddon>): void {
    const deleted = deleteFiles(layout, addon.manifest.files, pathsOf(installed.values(), addon.id));
    fs.rmSync(stateFile(layout, addon.id), { force: true });
    installed.delete(addon.id);
    log.ok(`${addon.name} ${addon.manifest.version} retiré : ${deleted} fichier(s) supprimé(s)`);
}

export async function syncAddons(dir: string, options: AddonsSyncOptions = {}): Promise<AddonsResult> {
    const layout = layoutOf(dir);
    const result: AddonsResult = { ok: false, at: new Date().toISOString(), installed: [], updated: [], removed: [], errors: [] };
    try {
        const baseVersion = requireBaseVersion(layout);
        const session = await connectServer(layout, options);
        const { wanted, mentioned } = readWanted(await fetchWantedAddons(session), result.errors);
        const installed = readInstalled(layout);

        for (const addon of [...installed.values()]) {
            if (mentioned.has(addon.id)) continue;
            try {
                uninstallAddon(layout, addon, installed);
                result.removed.push(addon.id);
            } catch (error) {
                result.errors.push({ id: addon.id, message: messageOf(error).slice(0, MESSAGE_LIMIT) });
                log.fail(failureOf(addon.name, error));
            }
        }
        for (const addon of wanted) {
            try {
                await installAddon(layout, session, addon, baseVersion, installed, result);
            } catch (error) {
                result.errors.push({ id: addon.id, message: messageOf(error).slice(0, MESSAGE_LIMIT) });
                log.fail(failureOf(addon.name, error));
            }
        }

        writeAddonsList(layout, installed);
        result.ok = result.errors.length === 0;
        writeResult(layout, result);
        const summary = `${result.installed.length} installé(s), ${result.updated.length} mis à jour, ${result.removed.length} retiré(s)`;
        if (result.ok) log.ok(`Addons synchronisés : ${summary}, ${installed.size} en place`);
        else log.warn(`Addons synchronisés avec ${result.errors.length} erreur(s) : ${summary}, ${installed.size} en place`);
        return result;
    } catch (error) {
        result.errors.push({ id: SYNC_ERROR_ID, message: messageOf(error).slice(0, MESSAGE_LIMIT) });
        if (fs.existsSync(path.join(layout.resources, ...CORE_CACHE))) writeResult(layout, result);
        throw error;
    }
}

export async function syncAddonsAfterUpdate(dir: string, session: SiteSession | undefined): Promise<void> {
    const layout = layoutOf(dir);
    log.step('Addons');
    try {
        await syncAddons(dir, { session });
    } catch (error) {
        const someInstalled = fs.existsSync(stateDir(layout)) && fs.readdirSync(stateDir(layout)).some((name) => name.endsWith('.json'));
        (someInstalled ? log.warn : log.skip)(`Addons non synchronisés : ${messageOf(error)} La mise à jour de la base, elle, est faite.`);
    }
}

export async function runAddonsSync(dir: string): Promise<number> {
    const layout = layoutOf(dir);
    log.title(`Addons Prax dans ${layout.root}`);
    const result = await syncAddons(dir);
    return result.ok ? 0 : 1;
}

export async function addonsStatus(dir: string): Promise<number> {
    const layout = layoutOf(dir);
    const baseVersion = requireBaseVersion(layout);
    log.title(`Addons Prax dans ${layout.root}`);
    log.info(`Base installée : ${baseVersion}`);
    const installed = readInstalled(layout);

    log.step('Installés');
    if (installed.size === 0) log.info('Aucun addon installé.');
    for (const addon of installed.values()) {
        log.ok(`${addon.name} (${addon.id}) ${addon.manifest.version}${addon.enabled ? '' : ' · désactivé'} : ${addon.manifest.resources.join(', ')}`);
    }
    const last = readJson<Partial<AddonsResult>>(cacheFile(layout, RESULT_FILE));
    if (last?.at) {
        const when = new Date(last.at).toLocaleString('fr-FR');
        if (last.ok) log.info(`Dernière synchro le ${when} : réussie.`);
        else log.warn(`Dernière synchro le ${when} : ${(last.errors ?? []).map((error) => `${error.id} : ${error.message}`).join(' ; ') || 'en échec'}`);
    }
    if (fs.existsSync(addonsRequestFile(layout))) log.info('Synchro demandée par la base, en attente de prax auto run.');

    let wanted: WantedAddon[];
    let mentioned: Set<string>;
    const errors: AddonsResult['errors'] = [];
    try {
        const session = await connectServer(layout, {});
        ({ wanted, mentioned } = readWanted(await fetchWantedAddons(session), errors));
    } catch (error) {
        log.warn(`État voulu par l'espace client indisponible : ${messageOf(error)}`);
        return 1;
    }

    log.step('Voulu par l\'espace client');
    if (wanted.length === 0 && errors.length === 0) log.info('Aucun addon affecté à ce serveur dans l\'espace client.');
    let changes = 0;
    for (const addon of wanted) {
        const current = installed.get(addon.id);
        const tooRecent = compareVersions(addon.minBase, baseVersion) > 0;
        if (current && current.manifest.version === addon.version) {
            log.ok(`${addon.name} ${addon.version} : à jour${addon.enabled === current.enabled ? '' : addon.enabled ? ' (sera activé)' : ' (sera désactivé)'}`);
            if (addon.enabled !== current.enabled) changes++;
        } else if (tooRecent) {
            log.warn(`${addon.name} ${addon.version} demande la base ${addon.minBase} ou plus récente : mets la base à jour avec prax update.`);
        } else {
            log.info(current ? `${addon.name} : ${current.manifest.version} → ${addon.version}` : `${addon.name} ${addon.version} : à installer`);
            changes++;
        }
    }
    for (const addon of installed.values()) {
        if (mentioned.has(addon.id)) continue;
        log.info(`${addon.name} ${addon.manifest.version} : plus affecté à ce serveur, sera retiré`);
        changes++;
    }
    for (const error of errors) log.warn(`${error.id} : ${error.message}`);
    if (changes > 0) log.info('→ prax addons sync pour appliquer ces changements.');
    return 0;
}
