import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import {
    chmod,
    copyFile,
    mkdir,
    lstat,
    readFile,
    readdir,
    realpath,
    rename,
    rm,
    statfs,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { isIpDestinationRule } from '@common/utils/destination-rule';

import {
    allowsCoreHost,
    parseCoreDownloadUrl,
} from '../../../docker/rootfs/etc/s6-overlay/scripts/core-download-policy.cjs';
import { coreDownloadDigest, readCoreDigest, verifiedCoreDigest } from './core-integrity';
import { PORT_PLAN_CAPABILITY, PortPlanStateStore } from './port-plan-state';
import {
    QUOTA_REGISTRATION_VERSION,
    QUOTA_WATERMARK_VERSION,
    readQuotaJournal,
} from './quota-ledger';
import { QUOTA_RECOVERY_FENCE, readRecoveryFence } from './quota-recovery-fence';
import { USER_QUOTA_VERSION, userQuotaRequiredOnDisk } from './user-quota';

const run = promisify(execFile);
export type CoreAction =
    | 'install'
    | 'rollback'
    | 'bundled'
    | 'profile'
    | 'start'
    | 'stop'
    | 'restart'
    | 'check';
export interface CoreRelease {
    url: string;
    sha256: string;
    build: string;
    arch: string;
}
export interface CoreIdentity {
    path: string;
    sha256: string;
    version: string;
}
export interface CoreSelection {
    mode: 'profile' | 'managed' | 'bundled';
    paused: boolean;
    binary?: CoreIdentity;
}
export interface CoreOperation {
    id: string;
    action: CoreAction;
    phase: string;
    status: 'running' | 'succeeded' | 'failed' | 'rolled-back';
    startedAt: string;
    finishedAt?: string;
    error?: string;
}
export interface CoreState extends CoreSelection {
    previous?: CoreSelection;
    recovery?: CoreSelection;
    operation?: CoreOperation;
    history: CoreOperation[];
}

/** One instance per node. No credentials or user configurations enter the journal. */
export class ManagedCoreStore {
    readonly root: string;
    readonly link: string;
    readonly stock: string;
    private state: CoreState = { mode: 'profile', paused: false, history: [] };
    private loaded?: Promise<void>;
    private identities = new Map<string, CoreIdentity>();
    constructor(
        root = '/var/lib/remnawave/core-manager',
        link = '/usr/local/bin/rw-core',
        stock = '/usr/local/bin/xray',
    ) {
        this.root = root;
        this.link = link;
        this.stock = stock;
    }
    async load(): Promise<CoreState> {
        this.loaded ??= this.initialize();
        await this.loaded;
        return structuredClone(this.state);
    }
    private async initialize() {
        await mkdir(this.root, { recursive: true, mode: 0o700 });
        try {
            this.state = JSON.parse(await readFile(join(this.root, 'state.json'), 'utf8'));
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
                throw new Error('Core journal is unreadable; restore it before changing the core');
        }
        if (this.state.operation?.status === 'running') {
            if (this.state.recovery) {
                Object.assign(this.state, this.state.recovery);
                if (this.state.binary) {
                    await verifiedCoreDigest(this.state.binary.path, this.state.binary.sha256);
                    await this.activate(this.state.binary.path);
                }
            }
            this.state.operation.status = 'failed';
            this.state.operation.phase = 'interrupted';
            this.state.operation.error =
                'Node restarted during the operation; previous selection restored. Check readiness.';
            this.state.operation.finishedAt = new Date().toISOString();
            delete this.state.recovery;
            await this.persist();
        }
        // A bundled selection follows the replacement image. A rollback snapshot
        // stored by digest remains pinned to its explicitly selected binary.
        if (
            this.state.mode === 'bundled' &&
            [this.stock, this.stock + '-default'].includes(this.state.binary?.path ?? '')
        ) {
            const current = await this.identity(this.state.binary!.path);
            if (current.sha256 !== this.state.binary!.sha256) {
                this.state.binary = current;
                await this.persist();
            }
        }
    }
    async identity(path = this.link, expectedSha256?: string): Promise<CoreIdentity> {
        const resolved = await realpath(path);
        const expected =
            expectedSha256 ?? (await coreDownloadDigest(resolved, this.root, this.stock));
        const sha256 =
            expected === undefined
                ? await readCoreDigest(resolved)
                : await verifiedCoreDigest(resolved, expected);
        const cached = this.identities.get(sha256);
        if (cached) return { ...cached, path: resolved };

        const { stdout } = await run(resolved, ['version'], { timeout: 5000, maxBuffer: 32_768 });
        const version = stdout.split('\n')[0].trim();
        if (!/^Xray\s/.test(version)) throw new Error('The executable is not an Xray core');
        const result = { path: resolved, sha256, version: version.slice(0, 300) };
        if (this.identities.size > 16) this.identities.clear();
        this.identities.set(sha256, result);
        return { ...result };
    }
    async snapshot(): Promise<CoreSelection> {
        const current = await this.identity();
        const path = join(this.root, current.sha256);
        if (current.path !== path) {
            try {
                await copyFile(current.path, path, constants.COPYFILE_EXCL);
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
            }
        }
        await verifiedCoreDigest(path, current.sha256);
        await chmod(path, 0o755);
        return { mode: this.state.mode, paused: this.state.paused, binary: { ...current, path } };
    }
    async begin(id: string, action: CoreAction) {
        await this.load();
        if (this.state.operation?.id === id || this.state.history.some((op) => op.id === id))
            return false;
        if (this.state.operation?.status === 'running')
            throw new Error('Another core operation is running');
        const changesBinary = ['install', 'rollback', 'bundled', 'profile'].includes(action);
        if (changesBinary) {
            const space = await statfs(this.root);
            if (space.bavail * space.bsize < 192 * 1024 * 1024)
                throw new Error('At least 192 MiB of free disk space is required');
        }
        const recovery = changesBinary
            ? await this.snapshot()
            : { mode: this.state.mode, paused: this.state.paused, binary: this.state.binary };
        this.state.recovery = recovery;
        if (this.state.operation)
            this.state.history = [this.state.operation, ...this.state.history].slice(0, 30);
        this.state.operation = {
            id,
            action,
            phase: 'preparing',
            status: 'running',
            startedAt: new Date().toISOString(),
        };
        await this.persist();
        return true;
    }
    async phase(phase: string) {
        if (this.state.operation) this.state.operation.phase = phase;
        await this.persist();
    }
    async select(selection: CoreSelection) {
        this.state.mode = selection.mode;
        this.state.paused = selection.paused;
        this.state.binary = selection.binary;
        await this.persist(); // journal before changing the active link
        if (selection.binary) await this.activate(selection.binary.path);
    }
    async finish(status: CoreOperation['status'], error?: string) {
        if (!this.state.operation) throw new Error('No operation');
        if (
            status === 'succeeded' &&
            ['install', 'rollback', 'bundled', 'profile'].includes(this.state.operation.action)
        ) {
            this.state.previous = this.state.recovery;
        }
        this.state.operation.status = status;
        this.state.operation.phase = status;
        this.state.operation.finishedAt = new Date().toISOString();
        this.state.operation.error = error?.slice(0, 500);
        delete this.state.recovery;
        await this.persist();
        // Only manager-owned content-addressed files; retain active and rollback images.
        const keep = new Set([
            this.state.binary?.path,
            this.state.previous?.binary?.path,
            await realpath(this.link).catch(() => ''),
        ]);
        for (const name of await readdir(this.root)) {
            const path = join(this.root, name);
            if (/^[a-f0-9]{64}$/.test(name) && !keep.has(path))
                await rm(path, { force: true }).catch(() => undefined);
        }
    }
    async restore() {
        if (!this.state.recovery) throw new Error('No recovery snapshot');
        const binary = this.state.recovery.binary;
        if (binary) await verifiedCoreDigest(binary.path, binary.sha256);
        await this.select(this.state.recovery);
    }
    async applyOverride(): Promise<boolean> {
        await this.load();
        if (this.state.mode === 'profile') return false;
        if (!this.state.binary) throw new Error('Managed core selection has no binary');
        await verifiedCoreDigest(this.state.binary.path, this.state.binary.sha256);
        await this.activate(this.state.binary.path);
        return true;
    }
    private async activate(path: string) {
        const tmp = this.link + '.managed-tmp';
        await rm(tmp, { force: true });
        await symlink(path, tmp);
        await rename(tmp, this.link);
    }
    private async persist() {
        const path = join(this.root, 'state.json');
        await writeFile(path + '.tmp', JSON.stringify(this.state), { mode: 0o600 });
        await rename(path + '.tmp', path);
    }
}

export function validateCoreRelease(release: CoreRelease) {
    const url = parseCoreDownloadUrl(release.url);
    const permitted =
        process.env.REMNACUST_CORE_ALLOWED_HOSTS === undefined
            ? isPublishedCoreRelease(release, url)
            : allowsCoreHost(url);
    if (!permitted) throw new Error('Core download host is not permitted');
    if (!/^[a-f0-9]{64}$/.test(release.sha256) || !/^[\w.+-]{1,100}$/.test(release.build))
        throw new Error('Invalid release metadata');
    const architecture = process.arch === 'x64' ? 'amd64' : process.arch;
    if (release.arch !== architecture)
        throw new Error('Core architecture does not match this node');
}

function isPublishedCoreRelease(release: CoreRelease, url: URL): boolean {
    return (
        /^\d+\.\d+\.\d+$/.test(release.build) &&
        ['amd64', 'arm64'].includes(release.arch) &&
        url.hostname === 'github.com' &&
        !url.search &&
        url.pathname ===
            `/lottman/Remnacust-core/releases/download/v${release.build}/remnacust-core-${release.build}-linux-${release.arch}`
    );
}

/** Only the fixed public repository may redirect to GitHub's asset storage.
 * Custom owner URLs keep their existing no-redirect behavior. */
export async function resolveCoreDownloadUrl(
    release: CoreRelease,
    request: typeof fetch = fetch,
): Promise<string> {
    const url = parseCoreDownloadUrl(release.url);
    if (!isPublishedCoreRelease(release, url)) return url.href;
    const response = await request(url.href, {
        redirect: 'manual',
        signal: AbortSignal.timeout(15_000),
    });
    try {
        if (response.status === 200) return url.href;
        if (![302, 303, 307, 308].includes(response.status))
            throw new Error(`Core release download returned HTTP ${response.status}`);
        const location = response.headers.get('location');
        if (!location) throw new Error('Core release download redirect is missing');
        const target = parseCoreDownloadUrl(location);
        if (
            target.hostname !== 'release-assets.githubusercontent.com' ||
            !target.pathname.startsWith('/github-production-release-asset/')
        )
            throw new Error('Core release download redirect is not permitted');
        return target.href;
    } finally {
        await response.body?.cancel();
    }
}

export async function validateCoreConfig(
    binary: string,
    config: Record<string, unknown>,
    root: string,
) {
    let binaryBytes: Promise<Buffer> | undefined;
    const hasCapability = async (marker: string): Promise<boolean> => {
        binaryBytes ??= readFile(binary);
        return (await binaryBytes).includes(Buffer.from(marker));
    };
    if (
        (await new PortPlanStateStore().read())?.required &&
        !(await hasCapability(PORT_PLAN_CAPABILITY))
    )
        throw new Error('The selected core cannot preserve independent port plans');
    const usageRequired = await lstat('/var/lib/remnanode/usage')
        .then(() => true)
        .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return false;
            throw error;
        });
    if (usageRequired && !(await hasCapability('remnacust-usage-receipts-v1')))
        throw new Error(
            'This node has durable usage receipts; the selected core cannot preserve their accounting',
        );
    if (await readRecoveryFence()) {
        if (!(await hasCapability(QUOTA_RECOVERY_FENCE)))
            throw new Error('The selected core cannot preserve the recovery pause');
    }
    const policy = await readFile('/var/lib/remnanode/host-policy.json', 'utf8')
        .then(
            (value) =>
                JSON.parse(value) as {
                    group?: string;
                    protectedInbounds?: string[];
                    routedIdentities?: boolean;
                    version?: string;
                    offlineReserves?: string;
                    quotaRegistrations?: string;
                    quotaCheckpoint?: { instance: string; sequence: string };
                    userQuota?: string;
                    groups?: Record<
                        string,
                        { fenceAll?: boolean; fencedOwners?: Record<string, boolean> }
                    >;
                    hosts?: Record<string, { domainMode?: string; domains?: string[] }>;
                },
        )
        .catch((error: NodeJS.ErrnoException) => {
            if (error.code === 'ENOENT') return null;
            throw new Error('Saved host policy cannot be verified before changing the core');
        });
    const userQuotaRequired = await userQuotaRequiredOnDisk();
    if (policy?.routedIdentities && !(await hasCapability('remnacust-routed-device-speed-v1')))
        throw new Error('The selected core cannot preserve routed quota ownership');
    const journal = await readQuotaJournal().catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT' && !policy?.offlineReserves) return null;
        throw error;
    });
    if (journal?.registrationsRequired || policy?.quotaRegistrations) {
        if (
            policy?.quotaRegistrations !== QUOTA_REGISTRATION_VERSION ||
            !(await hasCapability(QUOTA_REGISTRATION_VERSION))
        )
            throw new Error('The selected core cannot preserve durable quota registration');
    }
    if (journal?.watermarksRequired || policy?.quotaCheckpoint) {
        const checkpoint = policy?.quotaCheckpoint;
        if (
            !journal ||
            !checkpoint ||
            checkpoint.instance !== journal.instance ||
            !/^(0|[1-9][0-9]{0,15})$/.test(checkpoint.sequence) ||
            BigInt(checkpoint.sequence) > BigInt(journal.sequence) ||
            BigInt(checkpoint.sequence) < BigInt(journal.checkpoint) ||
            !(await hasCapability(QUOTA_WATERMARK_VERSION))
        )
            throw new Error(
                'The selected core or journal is behind the acknowledged quota checkpoint',
            );
    }
    if (
        (usageRequired || userQuotaRequired || policy?.userQuota || policy?.offlineReserves) &&
        !(await hasCapability('remnacust-unreserved-usage-v1'))
    )
        throw new Error('The selected core cannot preserve outside-grant quota accounting');
    if (userQuotaRequired || policy?.userQuota) {
        if (policy?.userQuota !== USER_QUOTA_VERSION)
            throw new Error('Recover the saved user quota policy before changing the core');
        if (!(await hasCapability(USER_QUOTA_VERSION)))
            throw new Error('The selected core cannot preserve autonomous user quotas');
        await run(
            binary,
            [
                'api',
                'inspect-checkpoint',
                '--input=/var/lib/remnacust/run/core-state/checkpoint.pb',
            ],
            {
                timeout: 15_000,
                maxBuffer: 16 * 1024,
            },
        );
    }
    if (
        (policy?.group ||
            policy?.protectedInbounds?.length ||
            Object.keys(policy?.hosts ?? {}).length) &&
        !(await hasCapability(
            policy?.version === 'xera-host-policy-v2'
                ? 'xera-host-policy-v2'
                : 'xera-host-policy-v1',
        ))
    ) {
        throw new Error(
            'This node has active host limits; the selected core does not support their enforcement',
        );
    }
    if (policy?.offlineReserves && !(await hasCapability('remnacust-quota-reserves-v1')))
        throw new Error(
            'This node has local quota reserves; the selected core cannot enforce them',
        );
    if (
        Object.values(policy?.groups ?? {}).some(
            (group) =>
                group?.fenceAll === true || Object.values(group?.fencedOwners ?? {}).includes(true),
        ) &&
        !(await hasCapability('remnacust-quota-fences-v1'))
    )
        throw new Error(
            'This node has a pending quota transition; the selected core cannot preserve it',
        );
    if (
        Object.values(policy?.hosts ?? {}).some(
            (host) => host.domainMode !== 'OFF' && host.domains?.some(isIpDestinationRule),
        ) &&
        !(await hasCapability('xera-destination-rules-v1'))
    )
        throw new Error('This node has IP/CIDR host rules; the selected core cannot enforce them');
    if (!Array.isArray(config.inbounds) || config.inbounds.length === 0)
        throw new Error('Node has no loaded configuration; connect it to the panel first');
    const path = join(root, 'validation.json');
    try {
        await writeFile(path, JSON.stringify(config), { mode: 0o600 });
        await run(binary, ['run', '-test', '-config', path], {
            timeout: 20_000,
            maxBuffer: 128 * 1024,
        });
    } catch {
        throw new Error(
            'Core configuration validation failed; inspect the profile and core compatibility',
        );
    } finally {
        await rm(path, { force: true });
    }
}
