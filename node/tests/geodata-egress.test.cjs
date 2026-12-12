const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { EventEmitter } = require('node:events');
const { mkdtemp, readdir, readFile, rm, stat, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { dirname, join } = require('node:path');
const { Readable } = require('node:stream');
const test = require('node:test');
const load = require('./load-typescript.cjs');

const utils = join(__dirname, '../src/common/utils');
const public4 = { address: '8.8.8.8', family: 4 };
const public6 = { address: '2606:4700::1111', family: 6 };
const private4 = { address: '10.0.0.42', family: 4 };
const exampleUrl = 'https://geodata.example/geoip.dat';
const unexpected = () => assert.fail('Unexpected DNS or transport call');

function openStream(lookup, request = unexpected, globals = {}) {
    return load(
        join(utils, 'open-public-https-stream.ts'),
        { 'node:dns/promises': { lookup }, 'node:https': { request } },
        globals,
    ).openPublicHttpsStream;
}

function response(statusCode, headers = {}, chunks = []) {
    return Object.assign(Readable.from(chunks), { statusCode, headers });
}

function requestWith(responses, requests = []) {
    return (url, options, onResponse) => {
        requests.push({ url, options });
        const reply = responses.shift();
        assert.ok(reply, 'Unexpected HTTPS request');
        return Object.assign(new EventEmitter(), { end: () => onResponse(reply) });
    };
}

async function fixtureDirectory(t) {
    const directory = await mkdtemp(join(tmpdir(), 'remnacust-geodata-'));
    t.after(() => rm(directory, { recursive: true, force: true }));
    return directory;
}

test('invalid URLs and nonpublic IP literals are refused before DNS or HTTPS', async () => {
    const open = openStream(unexpected);
    for (const url of [
        'https://[malformed/file',
        'http://geodata.example/file',
        'https://geodata.example:8443/file',
        'https://operator:fixture@geodata.example/file',
        'https://@geodata.example/file',
        '\0https://@geodata.example/file',
        'https://10.0.0.42/file',
        'https://[::1]/file',
        'https://[::ffff:192.168.1.1]/file',
        'https://[64:ff9b::a00:1]/file',
    ]) {
        await assert.rejects(open(url, new AbortController().signal), {
            message: /Invalid public HTTPS download URL|resolve exclusively to public addresses/,
        });
    }
});

test('an empty, nonpublic, or mixed-family DNS answer is refused before HTTPS', async () => {
    for (const answer of [
        [],
        [public6, private4],
        [public4, { address: '169.254.1.1', family: 4 }],
        [public4, { address: '100.64.1.1', family: 4 }],
        [public4, { address: 'fe80::1', family: 6 }],
        [public4, { address: '2001:db8::1', family: 6 }],
        [public4, { address: '2002::1', family: 6 }],
        [public4, { address: '3fff::1', family: 6 }],
        [public4, { address: 'fd00::1', family: 6 }],
    ]) {
        const open = openStream(async () => answer);
        await assert.rejects(open(exampleUrl, new AbortController().signal), /public addresses/);
    }
});

test('validates, pins and streams GitHub release redirects while retaining TLS identity and query', async (t) => {
    const file = join(await fixtureDirectory(t), 'geoip.dat');
    const { downloadFile } = load(join(utils, 'download-file.ts'), {}, { fetch: unexpected });
    const bytes = Buffer.from('geodata fixture');
    const github = 'https://github.com/example/geodata/releases/download/v1/geoip.dat';
    const release = 'https://release-assets.githubusercontent.com/asset?signature=fixture';
    const relative = response(301, { location: '/example/geodata/releases/download/v1/geoip.dat' });
    const redirect = response(302, { location: release });
    const requests = [];
    const hosts = [];
    const open = openStream(
        async (host, options) => {
            assert.deepEqual(options, { all: true, order: 'verbatim' });
            hosts.push(host);
            return host === 'github.com' ? [public4, public6] : [public6, public4];
        },
        requestWith([relative, redirect, response(200, {}, [bytes])], requests),
    );

    const result = await downloadFile('https://github.com:443/example/geodata/latest', file, {
        openStream: open,
    });
    assert.deepEqual(result, {
        size: bytes.length,
        sha256: createHash('sha256').update(bytes).digest('hex'),
    });
    assert.deepEqual(await readFile(file), bytes);
    await assert.rejects(stat(file + '.download'), { code: 'ENOENT' });
    assert.deepEqual(hosts, ['github.com', 'github.com', 'release-assets.githubusercontent.com']);
    assert.deepEqual(
        requests.map(({ url }) => url.href),
        ['https://github.com/example/geodata/latest', github, release],
    );
    assert.equal(relative.destroyed, true);
    assert.equal(redirect.destroyed, true);
    for (const [index, { url, options }] of requests.entries()) {
        const pinned = index < 2 ? public4 : public6;
        assert.equal(options.agent, false);
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(options.servername, undefined);
        assert.equal(options.hostname, undefined);
        assert.equal(options.family, pinned.family);
        options.lookup(url.hostname, {}, (error, address, family) => {
            assert.deepEqual([error, address, family], [null, pinned.address, pinned.family]);
        });
        options.lookup(url.hostname, { all: true }, (error, addresses) => {
            assert.deepEqual([error, addresses], [null, [pinned]]);
        });
    }
    assert.equal(hosts.length, 3);
});

test('applies URL and DNS policy to each redirect before any subsequent request', async () => {
    for (const [location, reason] of [
        ['http://geodata.example/other.dat', /Invalid public HTTPS download URL/],
        ['https://geodata.example:444/other.dat', /Invalid public HTTPS download URL/],
        ['//user@geodata.example/other.dat', /Invalid public HTTPS download URL/],
        ['https://mirror.example/other.dat', /public addresses/],
    ]) {
        const requests = [];
        const redirect = response(307, { location });
        const open = openStream(
            async (host) => (host === 'geodata.example' ? [public4] : [public6, private4]),
            requestWith([redirect], requests),
        );
        await assert.rejects(open(exampleUrl, new AbortController().signal), reason);
        assert.equal(requests.length, 1);
        assert.equal(redirect.destroyed, true);
    }
});

test('enforces a three-redirect limit and tears down refused responses', async () => {
    const replies = Array.from({ length: 4 }, () => response(308, { location: '/other.dat' }));
    const requests = [];
    const open = openStream(async () => [public4], requestWith([...replies], requests));
    await assert.rejects(
        open(exampleUrl, new AbortController().signal),
        /Invalid geodata redirect/,
    );
    assert.equal(requests.length, 4);
    assert.ok(replies.every((reply) => reply.destroyed));

    for (const reply of [
        response(302),
        response(404),
        response(200, { 'content-encoding': 'gzip' }),
    ]) {
        const open = openStream(async () => [public4], requestWith([reply]));
        await assert.rejects(
            open(exampleUrl, new AbortController().signal),
            /geodata (redirect|response)/,
        );
        assert.equal(reply.destroyed, true);
    }
});

test('a stalled DNS lookup obeys both the per-hop deadline and the download abort signal', async () => {
    for (const abortSource of ['dns', 'download']) {
        const resolver = new AbortController();
        const download = new AbortController();
        const open = openStream(() => new Promise(() => {}), unexpected, {
            AbortSignal: {
                any: AbortSignal.any,
                timeout: (ms) => {
                    assert.equal(ms, 3000);
                    return resolver.signal;
                },
            },
        });
        const pending = open(exampleUrl, download.signal);
        const reason = new Error('test deadline');
        (abortSource === 'dns' ? resolver : download).abort(reason);
        await assert.rejects(pending, (error) => error === reason);
    }
});

test('header and streaming size limits preserve the previous file and remove staging files', async (t) => {
    const file = join(await fixtureDirectory(t), 'geoip.dat');
    const { downloadFile } = load(join(utils, 'download-file.ts'), {}, { fetch: unexpected });
    await writeFile(file, 'previous asset');

    for (const [reply, reason] of [
        [response(200, { 'content-length': '5' }), /content-length exceeds 4 bytes/],
        [response(200, {}, [Buffer.from('abc'), Buffer.from('de')]), /body exceeds 4 bytes/],
    ]) {
        const open = openStream(async () => [public4], requestWith([reply]));
        await assert.rejects(
            downloadFile(exampleUrl, file, { openStream: open, maxSize: 4 }),
            reason,
        );
        assert.equal(await readFile(file, 'utf8'), 'previous asset');
        await assert.rejects(stat(file + '.download'), { code: 'ENOENT' });
        assert.deepEqual(await readdir(dirname(file)), ['geoip.dat']);
    }
});

test('legacy downloads still use fetch with its existing redirect, header, and digest options', async (t) => {
    const file = join(await fixtureDirectory(t), 'core');
    const redirects = [];
    const headers = { 'X-Test': 'fixture' };
    const bytes = 'core fixture';
    const checksum = createHash('sha256').update(bytes).digest('hex');
    const { downloadFile } = load(
        join(utils, 'download-file.ts'),
        {},
        {
            fetch: async (url, init) => {
                assert.equal(url, exampleUrl);
                assert.equal(init.headers, headers);
                assert.ok(init.signal instanceof AbortSignal);
                redirects.push(init.redirect);
                return Object.defineProperty(new Response(bytes), 'url', { value: exampleUrl });
            },
        },
    );
    await downloadFile(exampleUrl, file, { headers, expectedSha256: checksum });
    await downloadFile(exampleUrl, file, {
        headers,
        allowRedirects: false,
        expectedSha256: checksum,
    });
    assert.deepEqual(redirects, ['follow', 'error']);
    assert.equal(await readFile(file, 'utf8'), bytes);
});

test('geodata preparation opts into the policy, preserves existing assets and redacts failed URLs', async (t) => {
    const assetsDir = await fixtureDirectory(t);
    const messages = [];
    const url = 'https://operator:fixture@geodata.example/private-path?signature=fixture';
    const fetch = t.mock.fn(unexpected);
    const protectedStream = t.mock.fn(openStream(unexpected));
    const { downloadFile } = load(join(utils, 'download-file.ts'), {}, { fetch });
    const { GeodataService } = load(
        join(__dirname, '../src/modules/xray-core/geodata.service.ts'),
        {
            '@nestjs/common': {
                Injectable: () => (target) => target,
                Logger: class {
                    log() {}
                    warn() {}
                    error(message) {
                        messages.push(message);
                    }
                },
            },
            '@common/utils/download-file': { downloadFile },
            '@common/utils/get-elapsed-time': {
                getTime: () => 0,
                formatExecutionTime: () => '0ms',
            },
            '@common/utils/open-public-https-stream': {
                openPublicHttpsStream: protectedStream,
            },
        },
        { process: { env: { XRAY_LOCATION_ASSET: assetsDir } } },
    );
    const existing = join(assetsDir, 'existing.dat');
    await writeFile(existing, 'existing asset');
    await new GeodataService().prepare({
        assets: [
            { url, file: 'geoip.dat' },
            { url, file: 'existing.dat' },
        ],
    });
    assert.equal((await stat(join(assetsDir, 'geoip.dat'))).size, 0);
    await assert.rejects(stat(join(assetsDir, 'geoip.dat.download')), { code: 'ENOENT' });
    assert.equal(await readFile(existing, 'utf8'), 'existing asset');
    assert.equal(protectedStream.mock.callCount(), 1);
    assert.equal(fetch.mock.callCount(), 0);
    assert.deepEqual(messages, ['Failed to download geodata asset "geoip.dat".']);
});

test('concurrent download failures cannot remove a different transfer or publish partial data', async (t) => {
    const dir = await fixtureDirectory(t);
    const file = join(dir, 'geoip.dat');
    const { downloadFile } = load(join(utils, 'download-file.ts'), {}, { fetch: unexpected });
    const waiting = Promise.withResolvers();
    const started = Promise.withResolvers();
    const body = Readable.from((async function* () {
        yield Buffer.from('initial');
        started.resolve();
        await waiting.promise;
        yield Buffer.from(' final');
    })());
    const first = downloadFile(exampleUrl, file, { openStream: async () => ({ body }) });
    await started.promise;
    try {
        await assert.rejects(downloadFile(exampleUrl, file, {
            openStream: async () => ({ body: Readable.from([Buffer.from('too long')]) }),
            maxSize: 1,
        }), /body exceeds/);
        await assert.rejects(stat(file), { code: 'ENOENT' });
    } finally {
        waiting.resolve();
    }
    await first;
    assert.equal(await readFile(file, 'utf8'), 'initial final');
    assert.deepEqual(await readdir(dir), ['geoip.dat']);
});
