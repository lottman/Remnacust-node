import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, readFile, realpath } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { validateLocalCoreDownload } from '../../../docker/rootfs/etc/s6-overlay/scripts/core-download-policy.cjs';

const MAX_CORE_SIZE = 192 * 1024 * 1024;

export async function readCoreDigest(path: string): Promise<string> {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const info = await file.stat();
        if (!info.isFile() || info.size === 0 || info.size > MAX_CORE_SIZE)
            throw new Error('Invalid core executable');
        const digest = createHash('sha256');
        let size = 0;
        for await (const chunk of file.createReadStream({ autoClose: false })) {
            size += chunk.length;
            if (size > MAX_CORE_SIZE) throw new Error('Invalid core executable');
            digest.update(chunk);
        }
        return digest.digest('hex');
    } finally {
        await file.close();
    }
}

export async function verifiedCoreDigest(path: string, expected: string): Promise<string> {
    if (
        typeof expected !== 'string' ||
        !/^[a-f0-9]{64}$/.test(expected) ||
        (await readCoreDigest(path)) !== expected
    )
        throw new Error('Core executable integrity check failed');
    return expected;
}

export async function coreDownloadDigest(
    path: string,
    root: string,
    stock: string,
): Promise<string | undefined> {
    if (path === stock || path === stock + '-default') return undefined;
    if (path === stock + '-bootstrap') {
        return validateLocalCoreDownload(
            process.env.CUSTOM_CORE_URL ?? '',
            process.env.CUSTOM_CORE_SHA256 ?? '',
        ).sha256;
    }
    if (path === stock + '-custom') {
        try {
            const marker = JSON.parse(
                await readFile(join(dirname(stock), '.rw-core.json'), 'utf8'),
            );
            return validateLocalCoreDownload(marker.url, marker.sha256).sha256;
        } catch {
            throw new Error('Profile core executable integrity check failed');
        }
    }

    const digest = path.slice(root.length + 1);
    if (/^[a-f0-9]{64}$/.test(digest) && path === join(root, digest)) return digest;
    throw new Error('Core executable is outside trusted storage');
}

export async function verifiedSelectedCore(
    link: string,
    root = '/var/lib/remnawave/core-manager',
    stock = '/usr/local/bin/xray',
): Promise<string> {
    const path = await realpath(link);
    const expected = await coreDownloadDigest(path, root, stock);
    if (expected !== undefined) await verifiedCoreDigest(path, expected);
    return path;
}
