import { Module } from '@nestjs/common';
import { UuidV7Generator } from '@jcool/platform/identity';
import { ID_GENERATOR, type IdGeneratorPort } from './application/ports';
import { IdGeneratorService } from './application/services/id-generator.service';

@Module({
  providers: [
    { provide: ID_GENERATOR, useClass: UuidV7Generator },
    {
      provide: IdGeneratorService,
      inject: [ID_GENERATOR],
      useFactory: (ids: IdGeneratorPort) => new IdGeneratorService(ids),
    },
  ],
  exports: [IdGeneratorService],
})
export class IdentityModule {}
