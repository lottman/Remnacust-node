export function parseCoreDownloadUrl(value: string): URL;
export function allowsCoreHost(url: URL, configuredHosts?: string): boolean;
export function validateLocalCoreDownload(
    value: string,
    sha256: string,
): { url: string; sha256: string };
