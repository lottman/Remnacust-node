const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const {createRequire} = require('node:module');
const sourceRoot=path.join(__dirname,'../src');
function load(file,mocks={}) {
    const filename=path.join(sourceRoot,file),local=createRequire(filename),ref={exports:{}};
    const code=ts.transpileModule(fs.readFileSync(filename,'utf8'),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,experimentalDecorators:true}}).outputText;
    new Function('require','module','exports',code)(id=>Object.hasOwn(mocks,id)?mocks[id]:local(id),ref,ref.exports);
    return ref.exports;
}

test('concurrent management calls fail promptly; nested plugin work is allowed and release is idempotent',async()=>{
    const {CoreManagementBarrier}=load('modules/xray-core/core-management.ts');const barrier=new CoreManagementBarrier();
    const release=barrier.acquire();let ran=false;
    await assert.rejects(barrier.run(async()=>{ran=true;}),error=>error.getStatus()===503);
    assert.equal(ran,false);release();release();
    const second=barrier.acquire();release();assert.throws(()=>barrier.acquire(),error=>error.getStatus()===503);second();
    await barrier.run(async()=>{await barrier.run(async()=>{ran=true;});await assert.rejects(Promise.reject(Error('plugin failed')),/plugin failed/);});
    assert.equal(ran,true);
    await assert.rejects(barrier.run(async()=>{throw Error('write failed');}),/write failed/);
    await barrier.run(async()=>{});
});

test('a detached old async context cannot enter a different operation without acquiring its barrier',async()=>{
    const {CoreManagementBarrier}=load('modules/xray-core/core-management.ts');const barrier=new CoreManagementBarrier();let resume,late;
    await barrier.run(async()=>{late=new Promise(resolve=>resume=resolve).then(()=>barrier.run(async()=>{throw Error('must not run');}));});
    const release=barrier.acquire();resume();await assert.rejects(late,error=>error.getStatus()===503);release();
});

test('a waiting lifecycle command runs before new background work', async () => {
    const { CoreManagementBarrier } = load('modules/xray-core/core-management.ts');
    const barrier = new CoreManagementBarrier();
    const release = barrier.acquire();
    const calls = [];
    const lifecycle = barrier.run(async () => {
        assert.equal(barrier.isOwned(), true);
        calls.push('lifecycle');
        await barrier.run(async () => calls.push('nested'));
    }, {});
    await assert.rejects(barrier.run(async () => {}, {}), (error) => error.getStatus() === 503);
    release();
    assert.deepEqual(await barrier.tryRun(async () => calls.push('background')), { entered: false });
    await lifecycle;
    await barrier.run(async () => calls.push('background'));
    assert.deepEqual(calls, ['lifecycle', 'nested', 'background']);
});

test('a disconnected lifecycle caller cannot mutate Core after wait or reservation', async () => {
    const { CoreManagementBarrier } = load('modules/xray-core/core-management.ts');
    for (const reserved of [false, true]) {
        const barrier = new CoreManagementBarrier();
        const release = barrier.acquire();
        const controller = new AbortController();
        const command = barrier.run(async () => assert.fail('disconnected request ran'), {
            signal: controller.signal,
        });
        if (reserved) release();
        controller.abort();
        await assert.rejects(command, { name: 'AbortError' });
        release();
        assert.equal(barrier.isBusy(), false);
        await barrier.run(async () => {}, {});
    }
});

test('a lifecycle wait expires and releases the pending slot', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { CoreManagementBarrier } = load('modules/xray-core/core-management.ts');
    const barrier = new CoreManagementBarrier();
    const release = barrier.acquire();
    const command = barrier.run(async () => assert.fail('expired request ran'), {});
    const rejected = assert.rejects(command, (error) => error.getStatus() === 503);
    t.mock.timers.tick(3000);
    await rejected;
    const retry = barrier.run(async () => 'applied', {});
    release();
    assert.equal(await retry, 'applied');
});

test('closing the HTTP response prevents a waiting start or stop from reaching Core', async () => {
    const { EventEmitter } = require('node:events');
    const management = load('modules/xray-core/core-management.ts');
    const { CoreManagementBarrier } = management;
    const { XrayController } = load('modules/xray-core/xray.controller.ts', {
        '@common/exception/http-exception.filter': { HttpExceptionFilter: class {} },
        '@common/guards/jwt-guards': { JwtDefaultGuard: class {} },
        '@common/helpers/error-handler.helper': { errorHandler: (value) => value },
        '@libs/contracts/api': {
            XRAY_CONTROLLER: 'xray',
            XRAY_ROUTES: { START: 'start', STOP: 'stop', NODE_HEALTH_CHECK: 'health', LOGS: 'logs' },
        },
        './dtos/': {},
        './core-management': management,
        './xray.service': {},
    });
    for (const command of ['start', 'stop']) {
        const barrier = new CoreManagementBarrier();
        const run = (signal) => barrier.run(async () => assert.fail('closed request ran'), { signal });
        const controller = new XrayController({
            startXray: (_body, _ip, signal) => run(signal),
            stopXray: (_args, signal) => run(signal),
        });
        const reply = new EventEmitter();
        const release = barrier.acquire();
        const response =
            command === 'start' ? controller.startXray({}, '127.0.0.1', reply) : controller.stopXray(reply);
        const rejected = assert.rejects(response, { name: 'AbortError' });
        reply.emit('close');
        release();
        await rejected;
        assert.equal(reply.listenerCount('close'), 0);
        assert.equal(barrier.isBusy(), false);
    }
});

test('device removal cannot be acknowledged during checkpoint replacement, and retry reaches the actual handler',async()=>{
    const management=load('modules/xray-core/core-management.ts');
    const types=load('common/types/result.type.ts');
    const models={...load('modules/handler/models/remove-user.response.model.ts'),...load('modules/handler/models/add-user.response.model.ts'),...load('modules/handler/models/generic.response.model.ts')};
    const {HandlerService}=load('modules/handler/handler.service.ts',{
        'enhanced-ms':()=>'', 'sockdestroy':{hasCapNetAdmin:()=>false},
        '@remnawave/xtls-sdk-nestjs':{InjectXtls:()=>()=>{}},'@common/types':types,
        '@libs/contracts/constants/errors':{ERRORS:{INTERNAL_SERVER_ERROR:{code:'error'}}},
        '../_plugin/events/drop-connections':{DropConnectionsEvent:class{}},
        '../xray-core/core-management':management,'./masque-user':{},'./models':models,
        '../xray-core/core-rpc-deadline':require('./load-typescript.cjs')(path.join(sourceRoot,'modules/xray-core/core-rpc-deadline.ts')),
        './profile-user-handler':{ProfileUserHandler:class{constructor(api){this.removeUser=(...args)=>api.handler.removeUser(...args);}}},
    });
    const calls=[];
    const handler=new HandlerService({handler:{removeUser:async(tag,user)=>{calls.push(['remove',tag,user]);return {isOk:true};}}},
        {hasConfiguration:()=>true,hasProfileBindings:()=>false,getXtlsConfigInbounds:()=>new Set(['PORT-A']),removeUserFromInbound:async(...args)=>calls.push(['hash',...args])},{publish:()=>{}});
    handler.logger={debug(){},error(){},log(){}};
    const data={username:'123~0123456789abcdef01234567',hashData:{vlessUuid:'fixture-device'}};
    const release=management.coreManagement.acquire();
    await assert.rejects(handler.removeUser(data),error=>error.getStatus()===503);
    assert.equal(calls.length,0);release();
    const result=await handler.removeUser(data);assert.equal(result.isOk,true);assert.equal(result.response.success,true);
    assert.deepEqual(calls,[['remove','PORT-A',data.username],['hash','PORT-A','fixture-device']]);
    handler.internalService.hasConfiguration=()=>false;
    for (const method of ['addUser','removeUser','addUsers','removeUsers'])
        await assert.rejects(handler[method](data), error => error.getStatus() === 503 && /not synchronized/.test(error.message));
    assert.equal(calls.length,2,'unknown node state must not acknowledge or run a user mutation');
});
