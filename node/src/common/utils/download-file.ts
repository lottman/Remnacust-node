import type { ReadableStream as NodeReadableStream } from 'node:stream/web';

import { createHash, randomUUID } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const IDLE_TIMEOUT_MS = 5_000;
const TOTAL_TIMEOUT_MS = 15_000;
const MAX_SIZE = 128 * 1024 * 1024;

interface IDownloadOptions {
    headers?: Record<string, string>;
    allowRedirects?: boolean;
    openStream?: (url: string, signal: AbortSignal) => Promise<IDownloadStream>;
    idleTimeoutMs?: number;
    totalTimeoutMs?: number;
    maxSize?: number;
    expectedSha256?: string;
}

interface IDownloadStream {
    body: Readable;
    contentLength: string | null | undefined;
}

interface IDownloadResult {
    sha256: string;
    size: number;
}

async function openFetchStream(
    url: string,
    options: IDownloadOptions,
    signal: AbortSignal,
): Promise<IDownloadStream> {
    const response = await fetch(url, {
        redirect: options.allowRedirects === false ? 'error' : 'follow',
        headers: options.headers,
        signal,
    });

    if (!response.ok || !response.body) {
        throw new Error(`unexpected response ${response.status} ${response.statusText}`);
    }

    if (!response.url.startsWith('https:')) {
        throw new Error(`redirected to a non-https url "${response.url}"`);
    }

    return {
        body: Readable.fromWeb(response.body as NodeReadableStream),
        contentLength: response.headers.get('content-length'),
    };
}

export async function downloadFile(
    url: string,
    path: string,
    options: IDownloadOptions = {},
): Promise<IDownloadResult> {
    const {
        idleTimeoutMs = IDLE_TIMEOUT_MS,
        totalTimeoutMs = TOTAL_TIMEOUT_MS,
        maxSize = MAX_SIZE,
        expectedSha256,
    } = options;

    const tmpPath = `${path}.${randomUUID()}.download`;
    let staged = false;
    const controller = new AbortController();

    const idle = setTimeout(
        () => controller.abort(new Error(`no data received for ${idleTimeoutMs}ms`)),
        idleTimeoutMs,
    );

    try {
        const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(totalTimeoutMs)]);
        const { body, contentLength } = options.openStream
            ? await options.openStream(url, signal)
            : await openFetchStream(url, options, signal);

        idle.refresh();

        if (Number(contentLength) > maxSize) {
            body.destroy();
            throw new Error(`content-length exceeds ${maxSize} bytes`);
        }

        const digest = createHash('sha256');

        let size = 0;

        const file = await open(tmpPath, 'wx', 0o600);
        staged = true;
        await pipeline(
            body,
            async function* (chunks) {
                for await (const chunk of chunks) {
                    idle.refresh();

                    size += chunk.length;

                    if (size > maxSize) throw new Error(`body exceeds ${maxSize} bytes`);

                    digest.update(chunk);

                    yield chunk;
                }
            },
            file.createWriteStream(),
            { signal },
        );

        if (size === 0) throw new Error('empty response body');

        const sha256 = digest.digest('hex');

        if (expectedSha256 && sha256 !== expectedSha256.toLowerCase()) {
            throw new Error(`sha256 mismatch, got ${sha256}, expected ${expectedSha256}`);
        }

        await rename(tmpPath, path);

        return { sha256, size };
    } catch (error) {
        if (staged) {
            try {
                await rm(tmpPath, { force: true });
            } catch (cleanupError) {
                throw new AggregateError([error, cleanupError], 'Download cleanup failed');
            }
        }

        throw error;
    } finally {
        controller.abort();
        clearTimeout(idle);
    }
}
