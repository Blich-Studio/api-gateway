import { Module } from '@nestjs/common'
import { PostgresModule } from '../database/postgres.module'
import {
  createFirebaseKeySet,
  FIREBASE_KEY_SET,
  FirebaseTokenVerifier,
} from './firebase-token.verifier'
import { ReaderAuthGuard } from './reader-auth.guard'
import { ReaderTokenIssuer } from './reader-token.issuer'
import { ReadersController } from './readers.controller'
import { ReadersService } from './readers.service'

/**
 * Reader identity for the public website: the Firebase exchange, reader sessions
 * and the reader guard. Other modules import this module and use
 * `@UseGuards(ReaderAuthGuard)` with `@CurrentReader()`.
 */
@Module({
  imports: [PostgresModule],
  controllers: [ReadersController],
  providers: [
    { provide: FIREBASE_KEY_SET, useFactory: createFirebaseKeySet },
    FirebaseTokenVerifier,
    ReaderTokenIssuer,
    ReadersService,
    ReaderAuthGuard,
  ],
  // ReadersService is exported because the guard needs it wherever it is used.
  exports: [ReaderAuthGuard, ReadersService],
})
export class ReadersModule {}
