process.title = 'rc-node';
import 'zod/compile';
import compression from 'compression';
import helmet from 'helmet';
import morgan from 'morgan';
import { utilities as nestWinstonModuleUtilities, WinstonModule } from 'nest-winston';
import { ZodValidationPipe } from 'nestjs-zod';
import { chmod } from 'node:fs/promises';
import { Server, ServerOptions } from 'node:https';
import { createSecureContext, SecureContext } from 'node:tls';
import { createLogger } from 'winston';
import * as winston from 'winston';

import { HttpsOptions } from '@nestjs/common/interfaces/external/https-options.interface';
import { NestFactory } from '@nestjs/core';

import { TypedConfigService } from '@common/config/app-config/typed-config.service';
import { NotFoundExceptionFilter } from '@common/exception';
import { TokenAuthMiddleware } from '@common/middlewares';
import { createManagementIngress } from '@common/middlewares/management-ingress';
import { acquireInstanceLock } from '@common/utils/acquire-instance-lock';
import { parseNodePayload } from '@common/utils/decode-node-payload';
import { makeSniVerifier } from '@common/utils/decode-node-payload/decode-servername.util';
import { customLogFilter } from '@common/utils/filter-logs';
import { getDuplicateInstanceMessage } from '@common/utils/get-duplicate-instance-message';
import { getStartMessage } from '@common/utils/get-start-message';
import { createInternalHttpApp } from '@common/utils/internal-http-app';
import { isDevelopment } from '@common/utils/is-development';
import { privateInternalSocketPath } from '@common/utils/private-xtls-socket';
import { ROOT } from '@libs/contracts/api';
import {
    XRAY_INTERNAL_FULL_PATH,
    XRAY_INTERNAL_FULL_WEBHOOK_PATH,
} from '@libs/contracts/constants';

import { AppModule } from './app.module';

const logger = createLogger({
    transports: [new winston.transports.Console()],
    format: winston.format.combine(
        customLogFilter(),
        winston.format.timestamp({
            format: 'YYYY-MM-DD HH:mm:ss.SSS',
        }),
        winston.format.align(),
        // winston.format.ms(),
        nestWinstonModuleUtilities.format.nestLike('', {
            colors: true,
            prettyPrint: true,
            processId: false,
            appName: false,
        }),
    ),
    level: isDevelopment() ? 'debug' : 'info',
});

async function bootstrap(): Promise<void> {
    const internalSocketPath = privateInternalSocketPath(process.env.INTERNAL_SOCKET_PATH!);
    const sniVerification = process.env.SNI_VERIFICATION === 'true';

    const nodePayload = parseNodePayload(logger);

    let tlsCertOptions: HttpsOptions;

    if (sniVerification) {
        const realCtx: SecureContext = createSecureContext({
            key: nodePayload.nodeKeyPem,
            cert: nodePayload.nodeCertPem,
            ca: [nodePayload.caCertPem],
            minVersion: 'TLSv1.3',
        });

        const verifySni = makeSniVerifier(nodePayload.caCertPem, nodePayload.jwtPublicKey);

        tlsCertOptions = {
            SNICallback: (
                servername: string,
                cb: (err: Error | null, ctx?: SecureContext) => void,
            ) => (verifySni(servername) ? cb(null, realCtx) : cb(new Error('unknown sni'))),
        } as HttpsOptions;
    } else {
        tlsCertOptions = {
            key: nodePayload.nodeKeyPem,
            cert: nodePayload.nodeCertPem,
            ca: [nodePayload.caCertPem],
        } satisfies HttpsOptions;
    }

    const httpsOptions: HttpsOptions &
        Pick<ServerOptions, 'minVersion' | 'handshakeTimeout' | 'maxHeaderSize'> = {
        ...tlsCertOptions,
        requestCert: true,
        rejectUnauthorized: true,
        minVersion: 'TLSv1.3',
        handshakeTimeout: 10_000,
        maxHeaderSize: 16 * 1024,
    };

    const app = await NestFactory.create(AppModule, {
        httpsOptions,
        bodyParser: false,
        logger: WinstonModule.createLogger({
            instance: logger,
        }),
    });

    const nodeHttpServer: Server = app.getHttpServer();
    nodeHttpServer.keepAliveTimeout = 60_000;
    nodeHttpServer.headersTimeout = 61_000;

    app.use(compression());

    const config = app.get(TypedConfigService);

    app.use(helmet());

    if (isDevelopment()) {
        app.use(morgan('short'));
    }

    const ingress = createManagementIngress();
    app.use(ingress.parseManagementBody);

    app.useGlobalFilters(new NotFoundExceptionFilter());

    app.setGlobalPrefix(ROOT, {
        exclude: [XRAY_INTERNAL_FULL_PATH, XRAY_INTERNAL_FULL_WEBHOOK_PATH],
    });

    app.useGlobalPipes(new ZodValidationPipe());

    await app.init();

    const httpAdapter = app.getHttpAdapter();
    const httpServer = httpAdapter.getInstance();

    const internalAuth = new TokenAuthMiddleware(config);
    const internalApp = createInternalHttpApp(
        internalAuth.use.bind(internalAuth),
        ingress.forwardInternal(httpServer.handle.bind(httpServer)),
        [XRAY_INTERNAL_FULL_PATH, XRAY_INTERNAL_FULL_WEBHOOK_PATH],
    );

    const internalServer = internalApp.listen(internalSocketPath);
    await new Promise<void>((resolve, reject) => {
        internalServer.once('listening', resolve);
        internalServer.once('error', reject);
    });
    await chmod(internalSocketPath, 0o600);
    await app.listen(config.getOrThrow('NODE_PORT'));

    let internalServerClosed = false;

    const closeInternalServer = () => {
        if (internalServerClosed) return;
        internalServerClosed = true;

        internalServer.close(() => {
            logger.info('Shutting down...');
        });
    };

    app.enableShutdownHooks();

    process.on('SIGINT', closeInternalServer);
    process.on('SIGTERM', closeInternalServer);

    logger.info('\n' + (await getStartMessage(config.getOrThrow('NODE_PORT'), app)) + '\n');

    const instanceLockAcquired = await acquireInstanceLock();

    if (!instanceLockAcquired && !config.getOrThrow('SUPPRESS_DUPLICATE_INSTANCE_WARNING')) {
        logger.error('\n' + getDuplicateInstanceMessage() + '\n');
    }

    if (import.meta.webpackHot) {
        import.meta.webpackHot.accept();
        import.meta.webpackHot.dispose(() => app.close());
    }
}

void bootstrap().catch((e) => {
    logger.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
});
