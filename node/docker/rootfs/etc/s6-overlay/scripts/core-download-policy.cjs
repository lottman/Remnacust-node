'use strict';

function parseCoreDownloadUrl(value) {
    try {
        if (typeof value !== 'string' || value.length > 2048 || /[\s\\#]/.test(value))
            throw new Error();
        const url = new URL(value);
        if (
            !/^https:\/\//i.test(value) ||
            url.protocol !== 'https:' ||
            url.username ||
            url.password ||
            url.port
        )
            throw new Error();
        return url;
    } catch {
        throw new Error('Core download URL is not permitted');
    }
}

function allowsCoreHost(url, configuredHosts = process.env.REMNACUST_CORE_ALLOWED_HOSTS) {
    return (configuredHosts ?? '')
        .split(',')
        .some((host) => host.trim().toLowerCase() === url.hostname);
}

function validateLocalCoreDownload(value, sha256) {
    const url = parseCoreDownloadUrl(value);
    if (!allowsCoreHost(url)) throw new Error('Core download host is not permitted');
    if (typeof sha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(sha256))
        throw new Error('Core download requires an explicit SHA-256 checksum');
    return { url: url.href, sha256: sha256.toLowerCase() };
}

module.exports = { allowsCoreHost, parseCoreDownloadUrl, validateLocalCoreDownload };
