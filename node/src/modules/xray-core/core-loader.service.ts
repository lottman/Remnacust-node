import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
    chmod,
    mkdtemp,
    readFile,
    readlink,
    rename,
    rm,
    stat,
    symlink,
    writeFile,
} from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import prettyBytes from 'pretty-bytes';
import { z } from 'zod';

import { Injectable, Logger } from '@nestjs/common';

import { downloadFile } from '@common/utils/download-file';
import { formatExecutionTime, getTime } from '@common/utils/get-elapsed-time';

import { validateLocalCoreDownload } from '../../../docker/rootfs/etc/s6-overlay/scripts/core-download-policy.cjs';
import {
    CORE_FLAVOR_PATHS,
    CoreFlavor,
    requestedCoreFlavor,
    assertCoreFlavorConfiguration,
} from './core-flavor';
import { coreDownloadDigest, verifiedCoreDigest } from './core-integrity';
import { ManagedCoreStore, CoreIdentity } from './managed-core.store';

const CORE_LINK = '/usr/local/bin/rw-core';
const CORE_STOCK = '/usr/local/bin/xray';
const CORE_CUSTOM = '/usr/local/bin/xray-custom';
const CORE_MARKER = '/usr/local/bin/.rw-core.json';

const TOTAL_TIMEOUT_MS = 15_000;
const run = promisify(execFile);

export interface CoreFlavorTarget {
    flavor: CoreFlavor;
    binary: CoreIdentity;
    changed: boolean;
    preserveOverride?: boolean;
}

const CoreSchema = z.object({
    core: z.object({ url: z.string(), sha256: z.string() }).optional(),
});

type ProfileCore = ReturnType<typeof validateLocalCoreDownload>;

@Injectable()
export class CoreLoaderService {
    constructor(private readonly managed: ManagedCoreStore) {}
    private readonly logger = new Logger(CoreLoaderService.name);
    private readonly customIdentities = new Map<string, boolean>();

    public async prepare(geodata: unknown): Promise<void> {
        const target = await this.inspectFlavor(geodata);
        if (target) {
            await this.verifyFlavorPolicy(target.binary.path);
            const state = await this.managed.load();
            await this.managed.select({
                mode: target.preserveOverride ? state.mode : 'bundled',
                paused: state.paused,
                binary: target.binary,
            });
            return;
        }
        if (await this.managed.applyOverride()) return;
        const parsed = CoreSchema.safeParse(geodata ?? {});
        if (!parsed.success) throw new Error('Invalid custom core configuration');
        const configured = parsed.data.core;
        if (configured === undefined) {
            await this.restoreStock();
            return;
        }

        let core: ProfileCore;
        try {
            core = validateLocalCoreDownload(configured.url, configured.sha256);
        } catch {
            this.logger.warn('Profile core requires an allowed HTTPS URL and an explicit SHA-256');
            throw new Error('Invalid custom core configuration');
        }

        if (await this.isInstalled(core)) return;

        await this.install(core);
    }

    public async inspectFlavor(
        geodata: unknown,
        config?: Record<string, unknown>,
    ): Promise<CoreFlavorTarget | undefined> {
        const flavor = requestedCoreFlavor(geodata);
        if (flavor === undefined) return undefined;
        if (config) assertCoreFlavorConfiguration(flavor, config);
        const state = await this.managed.load();
        let binary = await this.managed.identity(CORE_FLAVOR_PATHS[flavor]);
        const current = await this.managed.identity();
        let preserveOverride = false;
        if (state.binary && !Object.values(CORE_FLAVOR_PATHS).includes(state.binary.path)) {
            const installed = await this.managed.identity(state.binary.path, state.binary.sha256);
            if (installed.sha256 !== state.binary.sha256)
                throw new Error('Managed core integrity check failed');
            if (
                installed.sha256 !== binary.sha256 &&
                (flavor !== 'custom' || !(await this.isCustomBinary(installed)))
            )
                throw new Error(
                    'Return the managed core to profile mode before applying the global flavor',
                );
            binary = installed;
            preserveOverride = true;
        }
        return { flavor, binary, changed: binary.sha256 !== current.sha256, preserveOverride };
    }

    public async acceptsFlavor(geodata: unknown, binary: CoreIdentity): Promise<boolean> {
        const flavor = requestedCoreFlavor(geodata);
        if (flavor === undefined) return true;
        const bundled = await this.managed.identity(CORE_FLAVOR_PATHS[flavor]);
        return (
            binary.sha256 === bundled.sha256 ||
            (flavor === 'custom' && (await this.isCustomBinary(binary)))
        );
    }

    private async isCustomBinary(binary: CoreIdentity): Promise<boolean> {
        if (!/\bRemnacust(?:-|\s)/.test(binary.version)) return false;
        const cached = this.customIdentities.get(binary.sha256);
        if (cached !== undefined) return cached;
        const details = await stat(binary.path);
        if (!details.isFile() || details.size > 192 * 1024 * 1024) return false;
        const bytes = await readFile(binary.path);
        const custom =
            bytes.includes(Buffer.from('xera-http')) &&
            (bytes.includes(Buffer.from('xera-host-policy-v2')) ||
                bytes.includes(Buffer.from('xera-host-policy-v1'))) &&
            createHash('sha256').update(bytes).digest('hex') === binary.sha256;
        if (this.customIdentities.size >= 16) this.customIdentities.clear();
        this.customIdentities.set(binary.sha256, custom);
        return custom;
    }

    public async verifyFlavorPolicy(binary: string): Promise<void> {
        try {
            await run(
                process.execPath,
                [
                    '-e',
                    "require('/etc/s6-overlay/scripts/core-boot.cjs').verifyCorePolicy(process.argv[1])",
                    binary,
                ],
                { timeout: 15_000, maxBuffer: 16 * 1024 },
            );
        } catch {
            throw new Error(
                'The selected core cannot safely preserve the saved policy, quotas or port plan',
            );
        }
    }

    public async flavors(selected: CoreIdentity | null, running: CoreIdentity | null) {
        const identities = await Promise.all(
            Object.entries(CORE_FLAVOR_PATHS).map(async ([flavor, path]) => ({
                flavor: flavor as CoreFlavor,
                binary: await this.managed.identity(path).catch(() => null),
            })),
        );
        const classify = async (identity: CoreIdentity | null): Promise<CoreFlavor | null> => {
            if (!identity) return null;
            return (
                identities.find((item) => item.binary?.sha256 === identity.sha256)?.flavor ??
                ((await this.isCustomBinary(identity).catch(() => false)) ? 'custom' : null)
            );
        };
        return {
            supportedFlavors: identities
                .filter((item) => item.binary !== null)
                .map((item) => item.flavor),
            selectedFlavor: await classify(selected),
            runningFlavor: await classify(running),
        };
    }

    private async isInstalled(core: ProfileCore): Promise<boolean> {
        try {
            const marker = JSON.parse(await readFile(CORE_MARKER, 'utf8'));
            const saved = validateLocalCoreDownload(marker.url, marker.sha256);
            if (saved.url !== core.url || saved.sha256 !== core.sha256) return false;

            await verifiedCoreDigest(CORE_CUSTOM, core.sha256);
            return (await readlink(CORE_LINK).catch(() => null)) === CORE_CUSTOM;
        } catch {
            return false;
        }
    }

    private async install(core: ProfileCore): Promise<void> {
        const ct = getTime();
        let directory: string | undefined;
        try {
            directory = await mkdtemp('/usr/local/bin/.xray-profile-');
            const staged = join(directory, 'core');
            const { sha256, size } = await downloadFile(core.url, staged, {
                totalTimeoutMs: TOTAL_TIMEOUT_MS,
                expectedSha256: core.sha256,
                allowRedirects: false,
            });

            await chmod(staged, 0o755);

            const { version } = await this.managed.identity(staged, core.sha256);

            const marker = join(directory, 'marker');
            await writeFile(marker, JSON.stringify({ url: core.url, sha256 }), { mode: 0o600 });
            await rename(staged, CORE_CUSTOM);
            await rename(marker, CORE_MARKER);
            await this.pointLinkAt(CORE_CUSTOM);

            this.logger.log(
                `Installed "${version}" (${prettyBytes(size)}) in ${formatExecutionTime(ct)}`,
            );
        } catch {
            this.logger.error('Failed to install the configured custom core');

            throw new Error('Could not install the configured custom core');
        } finally {
            if (directory)
                await rm(directory, { recursive: true, force: true }).catch(() => void 0);
        }
    }

    private async restoreStock(): Promise<void> {
        const current = await readlink(CORE_LINK).catch(() => null);

        const bootstrap = CORE_STOCK + '-bootstrap';
        const expected = await coreDownloadDigest(bootstrap, this.managed.root, CORE_STOCK).catch(
            () => undefined,
        );
        const target =
            expected && (await verifiedCoreDigest(bootstrap, expected).catch(() => false))
                ? bootstrap
                : CORE_STOCK;
        if (current === target) return;

        await this.pointLinkAt(target);
        await rm(CORE_MARKER, { force: true }).catch(() => void 0);
        await rm(CORE_CUSTOM, { force: true }).catch(() => void 0);

        this.logger.log('No profile core configured, restored the node-local selection.');
    }

    private async pointLinkAt(target: string): Promise<void> {
        const tmpLink = `${CORE_LINK}.tmp`;

        await rm(tmpLink, { force: true });
        await symlink(target, tmpLink);
        await rename(tmpLink, CORE_LINK);
    }
}
