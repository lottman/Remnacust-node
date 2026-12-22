const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

test('the cold config CLI connects to the private filesystem socket', async () => {
    const socketPath = '/run/remnacust-xray-AbCd123456/internal.sock';
    const input = fs
        .readFileSync(path.join(__dirname, '../src/bin/cli/cli.ts'), 'utf8')
        .replace(/^#![^\r\n]*\r?\n/, '');
    const source = ts.transpileModule(input, {
        compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
    }).outputText;
    const mockedProcess = {
        argv: ['node', 'cli', '--dump-config-raw'],
        env: { INTERNAL_SOCKET_PATH: socketPath, INTERNAL_REST_TOKEN: 'fixture-token' },
        exit: (code) => assert.fail(`unexpected exit ${code}`),
        stderr: { write: assert.fail },
    };
    const output = await new Promise((resolve) => {
        mockedProcess.stdout = { write: resolve };
        const request = (options, callback) => {
            assert.equal(options.socketPath, socketPath);
            assert.match(options.path, /^\/internal\/get-config\?token=/);
            const response = new EventEmitter();
            response.statusCode = 200;
            response.setEncoding = () => {};
            const req = new EventEmitter();
            req.end = () => {
                callback(response);
                response.emit('data', '{"inbounds":[]}\n');
                response.emit('end');
            };
            return req;
        };
        const modules = {
            'node:http': { request },
            '@common/utils/private-xtls-socket': { privateInternalSocketPath: (value) => value },
            'json-colorizer': {},
            sockdestroy: {},
            consola: {},
            fs,
        };
        const exports = {};
        new Function('require', 'exports', 'process', source)(
            (id) => modules[id],
            exports,
            mockedProcess,
        );
    });
    assert.equal(output, '{"inbounds":[]}\n');
});
