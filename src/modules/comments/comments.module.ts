import { Module } from '@nestjs/common'
import { PostgresModule } from '../database/postgres.module'
import { CommentsController } from './comments.controller'
import { CommentsService } from './comments.service'
import { ReaderCommentsController } from './reader-comments.controller'
import { ReadersModule } from '../readers/readers.module'

@Module({
  // Note: comments depends on readers (for the reader guard), never the reverse.
  imports: [PostgresModule, ReadersModule],
  controllers: [CommentsController, ReaderCommentsController],
  providers: [CommentsService],
  exports: [CommentsService],
})
export class CommentsModule {}
