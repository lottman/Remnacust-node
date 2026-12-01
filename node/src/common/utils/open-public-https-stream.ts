import type { LookupAddress } from 'node:dns';
import type { IncomingMessage } from 'node:http';

import { lookup } from 'node:dns/promises';
import { addAbortListener } from 'node:events';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';

const MAX_REDIRECTS = 3;
const DNS_TIMEOUT_MS = 3_000;
const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const nonpublic4 = new BlockList();
nonpublic4.addSubnet('0.0.0.0', 8);
nonpublic4.addSubnet('10.0.0.0', 8);
nonpublic4.addSubnet('100.64.0.0', 10);
nonpublic4.addSubnet('127.0.0.0', 8);
nonpublic4.addSubnet('169.254.0.0', 16);
nonpublic4.addSubnet('172.16.0.0', 12);
nonpublic4.addSubnet('192.0.0.0', 24);
nonpublic4.addSubnet('192.0.2.0', 24);
nonpublic4.addSubnet('192.88.99.0', 24);
nonpublic4.addSubnet('192.168.0.0', 16);
nonpublic4.addSubnet('198.18.0.0', 15);
nonpublic4.addSubnet('198.51.100.0', 24);
nonpublic4.addSubnet('203.0.113.0', 24);
nonpublic4.addSubnet('224.0.0.0', 4);
nonpublic4.addSubnet('240.0.0.0', 4);

const global6 = new BlockList();
global6.addSubnet('2000::', 3, 'ipv6');
const nonpublic6 = new BlockList();
nonpublic6.addSubnet('2001::', 23, 'ipv6');
nonpublic6.addSubnet('2001:db8::', 32, 'ipv6');
nonpublic6.addSubnet('2002::', 16, 'ipv6');
nonpublic6.addSubnet('3fff::', 20, 'ipv6');

function parseHttpsUrl(value: string, base?: URL): URL {
    const input = value.trim();
    const url = URL.parse(input, base);
    const hasUserinfo = /^(?:https:[/\\]*|[/\\]{2,})[^/\\?#]*@/i.test(input);
    if (
        !url ||
        url.protocol !== 'https:' ||
        /\p{Cc}/u.test(input) ||
        hasUserinfo ||
        url.username ||
        url.password ||
        url.port ||
        url.hash ||
        url.hostname.endsWith('.')
    ) {
        throw new Error('Invalid public HTTPS download URL');
    }
    return url;
}

function isPublicAddress({ address, family }: LookupAddress): boolean {
    if (family !== isIP(address)) return false;
    if (family === 4) return !nonpublic4.check(address);
    return (
        family === 6 &&
        !address.includes('%') &&
        global6.check(address, 'ipv6') &&
        !nonpublic6.check(address, 'ipv6')
    );
}

async function lookupAddresses(hostname: string, signal: AbortSignal): Promise<LookupAddress[]> {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(DNS_TIMEOUT_MS)]);
    deadline.throwIfAborted();
    let listener: ReturnType<typeof addAbortListener> | undefined;
    try {
        return await Promise.race([
            lookup(hostname, { all: true, order: 'verbatim' }),
            new Promise<never>((_, reject) => {
                listener = addAbortListener(deadline, () => reject(deadline.reason));
            }),
        ]);
    } finally {
        listener?.[Symbol.dispose]();
    }
}

async function resolvePublicAddress(hostname: string, signal: AbortSignal): Promise<LookupAddress> {
    signal.throwIfAborted();
    const family = isIP(hostname);
    const addresses = family
        ? [{ address: hostname, family }]
        : await lookupAddresses(hostname, signal);
    if (!addresses.length || addresses.some((address) => !isPublicAddress(address))) {
        throw new Error('Download destination does not resolve exclusively to public addresses');
    }
    return addresses[0];
}

export async function openPublicHttpsStream(url: string, signal: AbortSignal) {
    let destination = parseHttpsUrl(url);
    for (let hop = 0; ; hop++) {
        const hostname = destination.hostname.replace(/^\[|\]$/g, '');
        const pinned = await resolvePublicAddress(hostname, signal);
        signal.throwIfAborted();

        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            const req = request(
                destination,
                {
                    agent: false,
                    family: pinned.family,
                    lookup: (_hostname, { all }, callback) => {
                        if (all) callback(null, [pinned]);
                        else callback(null, pinned.address, pinned.family);
                    },
                    rejectUnauthorized: true,
                    signal,
                    headers: {
                        Accept: 'application/octet-stream',
                        'Accept-Encoding': 'identity',
                        'User-Agent': 'Remnacust-Geodata',
                    },
                },
                resolve,
            );
            req.once('error', reject);
            req.end();
        });

        if (REDIRECT_STATUS_CODES.has(response.statusCode ?? 0)) {
            const location = response.headers.location;
            response.destroy();
            if (!location || hop === MAX_REDIRECTS) throw new Error('Invalid geodata redirect');
            destination = parseHttpsUrl(location, destination);
            continue;
        }

        const encoding = response.headers['content-encoding'];
        if (
            !response.statusCode ||
            response.statusCode < 200 ||
            response.statusCode >= 300 ||
            (encoding && encoding !== 'identity')
        ) {
            response.destroy();
            throw new Error('Unexpected geodata response');
        }

        return { body: response, contentLength: response.headers['content-length'] };
    }
}
