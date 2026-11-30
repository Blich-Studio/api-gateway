import { Module } from '@nestjs/common'
import { AuthModule } from '../auth/auth.module'
import { PostgresModule } from '../database/postgres.module'
import { EditorialController, PublicContentController } from './editorial.controller'
import { EditorialService } from './editorial.service'

@Module({
  imports: [AuthModule, PostgresModule],
  controllers: [EditorialController, PublicContentController],
  providers: [EditorialService],
})
export class EditorialModule {}
