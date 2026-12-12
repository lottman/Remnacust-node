import { TNodeSystemInfo, TNodeSystemStats, ProfileTrafficSnapshot } from '@libs/contracts/models';

interface IXrayStats {
    numGoroutine: number;
    numGC: number;
    alloc: number;
    totalAlloc: number;
    sys: number;
    mallocs: number;
    frees: number;
    liveObjects: number;
    pauseTotalNs: number;
    uptime: number;
}

interface IPluginStats {
    torrentBlocker: {
        reportsCount: number;
    };
}

export class GetSystemStatsResponseModel {
    public xrayInfo: IXrayStats | null;
    public plugins: IPluginStats;
    public system: {
        stats: TNodeSystemStats;
        hostInfo?: TNodeSystemInfo;
        info?: { ipAddresses: string[] };
    };

    constructor(
        xrayInfo: IXrayStats | null,
        plugins: IPluginStats,
        systemStats: TNodeSystemStats,
        public readonly userStateSynchronized = false,
        public readonly bindingTraffic: ProfileTrafficSnapshot | null = null,
        ipAddresses?: string[],
        hostInfo?: TNodeSystemInfo,
    ) {
        this.xrayInfo = xrayInfo;
        this.plugins = plugins;
        this.system = {
            stats: systemStats,
            ...(hostInfo ? { hostInfo } : {}),
            ...(ipAddresses === undefined ? {} : { info: { ipAddresses } }),
        };
    }
}
