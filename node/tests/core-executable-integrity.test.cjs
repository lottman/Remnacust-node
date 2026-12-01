const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const test = require('node:test');
const load = require('./load-typescript.cjs');
const {
    installBootstrapCore,
} = require('../docker/rootfs/etc/s6-overlay/scripts/core-bootstrap.cjs');

const source = join(__dirname, '../src/modules/xray-core');
const fixture = 'plain Core verification fixture';
const checksum = createHash('sha256').update(fixture).digest('hex');
const url = 'https://mirror.example/core';
const unexpected = () => assert.fail('Unexpected download or executable invocation');

function setEnv(t, settings) {
    for (const [name, value] of Object.entries(settings)) {
        const previous = process.env[name];
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
        t.after(() => {
            if (previous === undefined) delete process.env[name];
            else process.env[name] = previous;
        });
    }
}

async function fixtureDirectory(t) {
    const directory = await fs.mkdtemp(join(tmpdir(), 'remnacust-core-integrity-'));
    t.after(() => fs.rm(directory, { recursive: true, force: true }));
    return directory;
}

test('profile downloads require an explicit local host and checksum before any file or network effect', async (t) => {
    setEnv(t, { REMNACUST_CORE_ALLOWED_HOSTS: undefined });
    const { CoreLoaderService } = load(join(source, 'core-loader.service.ts'), {
        'pretty-bytes': () => '',
        '@common/utils/download-file': { downloadFile: unexpected },
        '@common/utils/get-elapsed-time': { getTime: unexpected },
        './managed-core.store': {},
        'node:fs/promises': {},
    });
    const loader = new CoreLoaderService({
        applyOverride: async () => false,
        identity: unexpected,
    });
    const publishedUrl =
        'https://github.com/lottman/Remnacust-core/releases/download/v1.1.9/remnacust-core-1.1.9-linux-amd64';
    for (const candidate of [url, publishedUrl]) {
        await assert.rejects(
            loader.prepare({ core: { url: candidate, sha256: checksum } }),
            /Invalid custom core/,
        );
    }

    process.env.REMNACUST_CORE_ALLOWED_HOSTS = ' MIRROR.EXAMPLE ';
    for (const core of [
        { url },
        { url, sha256: 'incomplete' },
        { url: 'http://mirror.example/core', sha256: checksum },
        { url: 'https://other.example/core', sha256: checksum },
        { url: 'https://mirror.example:8443/core', sha256: checksum },
        { url: 'https://mirror.example/core#download', sha256: checksum },
        { url: 'https://user:fixture@mirror.example/core', sha256: checksum },
        { url: 'unparseable fixture', sha256: checksum },
    ]) {
        await assert.rejects(loader.prepare({ core }), {
            message: 'Invalid custom core configuration',
        });
    }
});

test('profile download disables redirects and a download refusal never reaches chmod or version probing', async (t) => {
    setEnv(t, { REMNACUST_CORE_ALLOWED_HOSTS: 'mirror.example' });
    const directory = await fixtureDirectory(t);
    const calls = [];
    const { CoreLoaderService } = load(join(source, 'core-loader.service.ts'), {
        'pretty-bytes': () => '',
        '@common/utils/download-file': {
            async downloadFile(requestUrl, _path, options) {
                calls.push([requestUrl, options.expectedSha256, options.allowRedirects]);
                throw Error('Fixture for a rejected redirect');
            },
        },
        '@common/utils/get-elapsed-time': { getTime: () => 0 },
        './managed-core.store': {},
        'node:fs/promises': {
            async readFile() {
                throw Error('No cached profile');
            },
            mkdtemp: async () => directory,
            rm: async () => {},
            chmod: unexpected,
            rename: unexpected,
        },
    });
    const loader = new CoreLoaderService({
        applyOverride: async () => false,
        identity: unexpected,
    });
    await assert.rejects(
        loader.prepare({ core: { url, sha256: checksum.toUpperCase() } }),
        /Could not install/,
    );
    assert.deepEqual(calls, [[url, checksum, false]]);
});

test('bootstrap default and invalid local settings leave the bundled fixture untouched without a request', async (t) => {
    setEnv(t, {
        CUSTOM_CORE_URL: undefined,
        CUSTOM_CORE_SHA256: undefined,
        REMNACUST_CORE_ALLOWED_HOSTS: undefined,
    });
    const stock = join(await fixtureDirectory(t), 'xray');
    const custom = stock + '-bootstrap';
    await fs.writeFile(stock, fixture);
    await fs.writeFile(custom, 'previous bootstrap fixture');
    assert.equal(await installBootstrapCore(custom, unexpected, unexpected), false);

    process.env.CUSTOM_CORE_URL = url;
    process.env.REMNACUST_CORE_ALLOWED_HOSTS = 'mirror.example';
    await assert.rejects(installBootstrapCore(custom, unexpected, unexpected), /explicit SHA-256/);
    process.env.CUSTOM_CORE_SHA256 = checksum;
    process.env.REMNACUST_CORE_ALLOWED_HOSTS = '';
    await assert.rejects(
        installBootstrapCore(custom, unexpected, unexpected),
        /host is not permitted/,
    );
    assert.equal(await fs.readFile(stock, 'utf8'), fixture);
    await assert.rejects(fs.stat(custom), { code: 'ENOENT' });
});

test('bootstrap rejects redirects and hash mismatches before probing any executable', async (t) => {
    setEnv(t, {
        CUSTOM_CORE_URL: url,
        CUSTOM_CORE_SHA256: checksum,
        REMNACUST_CORE_ALLOWED_HOSTS: 'mirror.example',
    });
    const directory = await fixtureDirectory(t);
    const target = join(directory, 'xray-bootstrap');
    let requests = 0;
    await assert.rejects(
        installBootstrapCore(
            target,
            async (requestUrl, options) => {
                requests++;
                assert.equal(requestUrl, url);
                assert.equal(options.redirect, 'manual');
                return new Response(null, {
                    status: 302,
                    headers: { location: 'https://mirror.example/other' },
                });
            },
            unexpected,
        ),
        /download rejected/,
    );
    assert.equal(requests, 1);
    await assert.rejects(
        installBootstrapCore(
            target,
            async () => new Response('different fixture bytes'),
            unexpected,
        ),
        /integrity check/,
    );
    assert.deepEqual(await fs.readdir(directory), []);
});

test('bootstrap stages hash-verified bytes, then uses a mocked version probe before publishing', async (t) => {
    setEnv(t, {
        CUSTOM_CORE_URL: url,
        CUSTOM_CORE_SHA256: checksum.toUpperCase(),
        REMNACUST_CORE_ALLOWED_HOSTS: 'mirror.example',
    });
    const directory = await fixtureDirectory(t);
    const target = join(directory, 'xray-bootstrap');
    let probes = 0;
    assert.equal(
        await installBootstrapCore(
            target,
            async () => new Response(fixture),
            async (staged, args) => {
                probes++;
                assert.equal(await fs.readFile(staged, 'utf8'), fixture);
                assert.deepEqual(args, ['version']);
                await assert.rejects(fs.stat(target), { code: 'ENOENT' });
                return { stdout: 'Xray 1.2.3 fixture' };
            },
        ),
        true,
    );
    assert.equal(probes, 1);
    assert.deepEqual(await fs.readdir(directory), ['xray-bootstrap']);
});

test('managed identity verifies saved and staged digests before probing or returning a cached version', async (t) => {
    const probes = [];
    const { ManagedCoreStore } = load(join(source, 'managed-core.store.ts'), {
        '@common/utils/destination-rule': {},
        './port-plan-state': {},
        './quota-ledger': {},
        './quota-recovery-fence': {},
        './user-quota': {},
        'node:child_process': {
            execFile(path, args, _options, callback) {
                probes.push([path, args]);
                callback(null, { stdout: 'Xray 1.2.3 fixture\n' });
            },
        },
    });

    const directory = await fs.realpath(await fixtureDirectory(t));
    const stock = join(directory, 'xray');
    const store = new ManagedCoreStore(directory, stock, stock);
    const installed = join(directory, checksum);
    const staged = join(directory, 'staged');
    await fs.writeFile(staged, fixture);
    await fs.writeFile(installed, 'different saved bytes');
    await assert.rejects(store.identity(installed), /integrity check failed/);
    await assert.rejects(store.identity(staged, '0'.repeat(64)), /integrity check failed/);
    await assert.rejects(store.identity(staged), /outside trusted storage/);
    assert.deepEqual(probes, []);

    assert.equal((await store.identity(staged, checksum)).sha256, checksum);
    await fs.writeFile(installed, fixture);
    assert.equal((await store.identity(installed)).path, installed);
    await fs.writeFile(installed, fixture.replace('plain', 'other'));
    await assert.rejects(store.identity(installed), /integrity check failed/);
    assert.deepEqual(probes, [[staged, ['version']]]);

    await fs.writeFile(stock, 'bundled fixture');
    await store.identity(stock);
    assert.deepEqual(probes.at(-1), [stock, ['version']]);
});
