import { IQueryHandler, QueryHandler } from '@nestjs/cqrs';

import { GetAsnPrefixesQuery } from './get-asn-prefixes.query';
import { AsnLmdbService } from '../../asn-lmdb.service';

@QueryHandler(GetAsnPrefixesQuery)
export class GetAsnPrefixesHandler implements IQueryHandler<GetAsnPrefixesQuery> {
    constructor(private readonly asnLmdbService: AsnLmdbService) {}

    async execute(query: GetAsnPrefixesQuery) {
        return this.asnLmdbService.getByAsn(query.asn);
    }
}
