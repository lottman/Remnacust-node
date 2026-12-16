import { IQueryHandler, QueryHandler } from '@nestjs/cqrs';

import { GetInterfaceStatsQuery } from './get-interface-stats.query';
import { NetworkStatsService } from '../../network-stats.service';

@QueryHandler(GetInterfaceStatsQuery)
export class GetInterfaceStatsHandler implements IQueryHandler<GetInterfaceStatsQuery> {
    constructor(private readonly networkStatsService: NetworkStatsService) {}

    async execute() {
        return this.networkStatsService.getDefault();
    }
}
