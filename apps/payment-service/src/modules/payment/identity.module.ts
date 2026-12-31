import { Module } from '@nestjs/common';
import { UuidV7Generator } from '@jcool/platform/identity';
import { ID_GENERATOR } from './application/ports/id-generator.port';

@Module({
  providers: [{ provide: ID_GENERATOR, useClass: UuidV7Generator }],
  exports: [ID_GENERATOR],
})
export class IdentityModule {}
