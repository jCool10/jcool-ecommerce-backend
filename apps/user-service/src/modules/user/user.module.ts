import { Module } from '@nestjs/common';
import { PASSWORD_HASHER, USER_REPOSITORY } from './application/ports';
import { USER_FACADE } from './application/public/user-facade.port';
import { IdentityModule } from './identity.module';
import { Argon2PasswordHasher, DrizzleUserRepository, UserFacadeAdapter } from './infrastructure';

@Module({
  imports: [IdentityModule],
  providers: [
    { provide: USER_REPOSITORY, useClass: DrizzleUserRepository },
    { provide: PASSWORD_HASHER, useClass: Argon2PasswordHasher },
    { provide: USER_FACADE, useClass: UserFacadeAdapter },
  ],
  exports: [USER_REPOSITORY, PASSWORD_HASHER, USER_FACADE],
})
export class UserModule {}
