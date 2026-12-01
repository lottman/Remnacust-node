const assert = require('node:assert/strict');
const { generateKeyPairSync } = require('node:crypto');
const { IncomingMessage, ServerResponse } = require('node:http');
const path = require('node:path');
const { PassThrough } = require('node:stream');
const test = require('node:test');
const zlib = require('node:zlib');
const jwt = require('jsonwebtoken');
const load = require('./load-typescript.cjs');

const loadSource = (file) => load(path.resolve(__dirname, '../src/common', file));
const { createManagementIngress } = loadSource('middlewares/management-ingress.ts');
const { JwtStrategy } = loadSource('guards/jwt-guards/strategies/validate-token.ts');
const { TokenAuthMiddleware } = loadSource('middlewares/token-auth.middleware.ts');
const { createInternalHttpApp } = loadSource('utils/internal-http-app.ts');

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
new JwtStrategy({ getOrThrow: () => publicKey });

function request(body, { url = '/node/fixture', method = 'POST', headers = {} } = {}) {
    const socket = new PassThrough();
    const req = new IncomingMessage(socket);
    req.url = url;
    req.method = method;
    req.headers = {
        ...(body && {
            'content-type': 'application/json',
            'content-length': String(body.length),
        }),
        ...headers,
    };
    if (body) req.push(body);
    req.push(null);
    req.complete = true;
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    return { req, res, socket };
}

function runIngress(ingress, { req, res }) {
    return new Promise((resolve) => ingress.parseManagementBody(req, res, resolve));
}

test('JWT rejection occurs before the JSON parser or decoder reads the request', async () => {
    const ingress = createManagementIngress();
    const malformedJson = zlib.gzipSync('{');
    const now = Math.floor(Date.now() / 1000);
    const valid = jwt.sign({ exp: now + 60 }, privateKey, { algorithm: 'RS256' });
    const headers = [
        ['missing', undefined],
        ['wrong scheme', 'Basic ' + valid],
        ['malformed', 'Bearer invalid'],
        ['wrong key', 'Bearer ' + jwt.sign({}, otherKey, { algorithm: 'RS256' })],
        ['expired', 'Bearer ' + jwt.sign({ exp: now - 60 }, privateKey, { algorithm: 'RS256' })],
        ['inactive', 'Bearer ' + jwt.sign({ nbf: now + 60 }, privateKey, { algorithm: 'RS256' })],
        ['wrong algorithm', 'Bearer ' + jwt.sign({}, privateKey, { algorithm: 'RS384' })],
    ];

    for (const [label, authorization] of headers) {
        const fixture = request(malformedJson, {
            headers: { authorization, 'content-encoding': 'gzip' },
        });
        const error = await runIngress(ingress, fixture);
        assert.deepEqual(
            error.getResponse(),
            { message: 'Unauthorized', error: 'Unauthorized', statusCode: 401 },
            label,
        );
        assert.equal(fixture.res.getHeader('connection'), 'close', label);
        assert.equal(Object.hasOwn(fixture.req, 'body'), false, label);
        assert.equal(fixture.req.readableFlowing, null, label);
    }

    const fixture = request(malformedJson, {
        headers: { authorization: 'Bearer ' + valid, 'content-encoding': 'gzip' },
    });
    assert.equal((await runIngress(ingress, fixture)).type, 'entity.parse.failed');
    assert.equal(Object.hasOwn(fixture.req, 'body'), true);
});

test('body framing controls parsing even on a GET request', async () => {
    const ingress = createManagementIngress();
    const bodyless = request(null, { method: 'GET' });
    assert.equal(await runIngress(ingress, bodyless), undefined);
    assert.equal(Object.hasOwn(bodyless.req, 'body'), false);

    const framed = request(Buffer.from('{'), {
        method: 'GET',
        headers: { 'content-length': undefined, 'transfer-encoding': 'chunked' },
    });
    assert.equal((await runIngress(ingress, framed)).getStatus(), 401);
    assert.equal(Object.hasOwn(framed.req, 'body'), false);
});

test('authenticated JSON keeps every supported encoding and the existing optional claims', async () => {
    const ingress = createManagementIngress();
    const token = jwt.sign({}, privateKey, { algorithm: 'RS256', noTimestamp: true });
    const payload = { users: [{ id: 'fixture' }] };
    const bytes = Buffer.from(JSON.stringify(payload));
    const encoders = {
        identity: (value) => value,
        gzip: zlib.gzipSync,
        deflate: zlib.deflateSync,
        br: zlib.brotliCompressSync,
        zstd: zlib.zstdCompressSync,
    };

    for (const [encoding, encode] of Object.entries(encoders)) {
        const fixture = request(encode(bytes), {
            headers: {
                authorization: 'bearer ' + token,
                'content-encoding': encoding,
                'content-length': undefined,
                'transfer-encoding': 'chunked',
            },
        });
        assert.equal(await runIngress(ingress, fixture), undefined, encoding);
        assert.deepEqual(fixture.req.body, payload, encoding);
    }
});

test('private token-authenticated configuration and webhook requests retain their routing and body', async () => {
    const ingress = createManagementIngress();
    const privateToken = 'fixture-local-token';
    const auth = new TokenAuthMiddleware({ getOrThrow: () => privateToken });
    const routes = ['/internal/get-config', '/internal/webhook'];
    const forwarded = [];
    const privateApp = createInternalHttpApp(
        auth.use.bind(auth),
        ingress.forwardInternal((req, res, next) => {
            ingress.parseManagementBody(req, res, (error) => {
                if (error) return next(error);
                forwarded.push([req.method, req.url, req.body]);
                res.end();
            });
        }),
        routes,
    );

    const webhook = routes[1] + '?token=' + privateToken;
    const body = Buffer.from(JSON.stringify({ event: 'fixture' }));
    const deniedExternal = request(body, { url: webhook });
    assert.equal((await runIngress(ingress, deniedExternal)).getStatus(), 401);
    assert.equal(Object.hasOwn(deniedExternal.req, 'body'), false);

    const deniedPrivate = request(Buffer.from('{'), { url: routes[1] + '?token=wrong' });
    privateApp.handle(deniedPrivate.req, deniedPrivate.res);
    assert.equal(deniedPrivate.socket.destroyed, true);
    assert.equal(Object.hasOwn(deniedPrivate.req, 'body'), false);
    assert.deepEqual(forwarded, []);

    const config = routes[0] + '?token=' + privateToken;
    for (const fixture of [
        request(null, { url: config, method: 'GET' }),
        request(body, { url: webhook }),
    ]) {
        await new Promise((resolve) => {
            fixture.res.once('finish', resolve);
            privateApp.handle(fixture.req, fixture.res);
        });
        assert.equal(fixture.res.statusCode, 200);
    }
    assert.deepEqual(forwarded, [
        ['GET', config, undefined],
        ['POST', webhook, { event: 'fixture' }],
    ]);
});
