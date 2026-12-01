'use strict';

const { execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createWriteStream } = require('node:fs');
const { chmod, mkdtemp, rename, rm } = require('node:fs/promises');
const { dirname, join } = require('node:path');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const { validateLocalCoreDownload } = require('./core-download-policy.cjs');

const MAX_SIZE = 128 * 1024 * 1024;
const run = promisify(execFile);

async function installBootstrapCore(target, request = fetch, probe = run) {
    await rm(target, { force: true });
    if (!process.env.CUSTOM_CORE_URL) return false;

    const { url, sha256 } = validateLocalCoreDownload(
        process.env.CUSTOM_CORE_URL,
        process.env.CUSTOM_CORE_SHA256,
    );
    const directory = await mkdtemp(join(dirname(target), '.xray-bootstrap-'));
    const staged = join(directory, 'core');
    const signal = AbortSignal.timeout(60_000);
    try {
        const response = await request(url, { redirect: 'manual', signal });
        if (
            !response.ok ||
            !response.body ||
            Number(response.headers.get('content-length')) > MAX_SIZE
        ) {
            await response.body?.cancel();
            throw new Error('Core download rejected');
        }
        let size = 0;
        const digest = createHash('sha256');
        await pipeline(
            response.body,
            async function* (chunks) {
                for await (const chunk of chunks) {
                    size += chunk.length;
                    if (size > MAX_SIZE) throw new Error('Core download exceeds size limit');
                    digest.update(chunk);
                    yield chunk;
                }
            },
            createWriteStream(staged, { flags: 'wx', mode: 0o600 }),
            { signal },
        );
        if (size === 0 || digest.digest('hex') !== sha256)
            throw new Error('Core download failed its integrity check');
        await chmod(staged, 0o755);
        const { stdout } = await probe(staged, ['version'], { timeout: 10_000, maxBuffer: 32_768 });
        if (!/^Xray\s/.test(stdout)) throw new Error('Core version check failed');
        await rename(staged, target);
        return true;
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

module.exports = { installBootstrapCore };
if (require.main === module) {
    installBootstrapCore('/usr/local/bin/xray-bootstrap').then(
        (installed) => {
            if (installed) process.stdout.write('[init-env] Verified custom core installed\n');
        },
        () => {
            process.stderr.write(
                '[init-env] Custom core installation rejected; using the normal core selection\n',
            );
        },
    );
}
