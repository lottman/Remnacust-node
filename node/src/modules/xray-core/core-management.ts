import type { Response } from 'express';

import { AsyncLocalStorage } from 'node:async_hooks';

import { ServiceUnavailableException } from '@nestjs/common';

const LIFECYCLE_WAIT_MS = 3_000;

// One node process owns both the private core API and its restart checkpoint.
// Never acknowledge a credential edit between preparing that file and restart.
export class CoreManagementBarrier {
    private active: symbol | null = null;
    private lifecycleWaiter?: () => void;
    private readonly context = new AsyncLocalStorage<symbol>();

    isBusy(): boolean {
        return this.active !== null;
    }

    isOwned(): boolean {
        return this.active !== null && this.context.getStore() === this.active;
    }

    acquire(): () => void {
        if (this.isOwned()) return () => {};
        if (this.active) throw this.busyError();
        const token = Symbol('core management operation');
        this.active = token;
        return () => {
            if (this.active !== token) return;
            this.active = null;
            this.lifecycleWaiter?.();
        };
    }

    private busyError() {
        return new ServiceUnavailableException(
            'Core configuration is changing; retry after synchronization',
        );
    }

    private waitForLifecycle(signal?: AbortSignal): Promise<() => void> {
        if (this.lifecycleWaiter) throw this.busyError();
        return new Promise((resolve, reject) => {
            const clear = () => {
                this.lifecycleWaiter = undefined;
                clearTimeout(timer);
                signal?.removeEventListener('abort', abort);
            };
            const abort = () => {
                clear();
                reject(signal?.reason);
            };
            const timer = setTimeout(() => {
                clear();
                reject(this.busyError());
            }, LIFECYCLE_WAIT_MS);
            this.lifecycleWaiter = () => {
                clear();
                resolve(this.acquire());
            };
            signal?.addEventListener('abort', abort, { once: true });
        });
    }

    async run<T>(action: () => Promise<T>, lifecycle?: { signal?: AbortSignal }): Promise<T> {
        const signal = lifecycle?.signal;
        signal?.throwIfAborted();
        const release =
            lifecycle && this.active && !this.isOwned()
                ? await this.waitForLifecycle(signal)
                : this.acquire();
        try {
            signal?.throwIfAborted();
            return await this.context.run(this.active!, action);
        } finally {
            release();
        }
    }

    async tryRun<T>(
        action: () => Promise<T>,
    ): Promise<{ entered: false } | { entered: true; value: T }> {
        if (this.active && this.context.getStore() !== this.active) return { entered: false };
        return { entered: true, value: await this.run(action) };
    }
}

export const coreManagement = new CoreManagementBarrier();

export async function withCoreLifecycleRequest<T>(
    reply: Response | undefined,
    work: (signal?: AbortSignal) => Promise<T>,
): Promise<T> {
    if (!reply) return work();
    const controller = new AbortController();
    const abort = () => controller.abort();
    reply.once('close', abort);
    try {
        if (reply.destroyed) abort();
        return await work(controller.signal);
    } finally {
        reply.removeListener('close', abort);
    }
}
