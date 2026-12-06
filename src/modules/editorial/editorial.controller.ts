import {
  Body,
  Controller,
  Delete,
  Get,
  Header,
  Param,
  ParseEnumPipe,
  ParseUUIDPipe,
  Post,
  Put,
  UseGuards,
} from '@nestjs/common'
import { SkipThrottle } from '@nestjs/throttler'
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard'
import { RolesGuard } from '../auth/guards/roles.guard'
import { Roles } from '../auth/decorators/roles.decorator'
import { EditorialService } from './editorial.service'

enum Section {
  Articles = 'articles',
  Projects = 'projects',
}

// Not counted by the address-keyed limit: the website's server reads these
// for every visitor and arrives as one caller, so a busy minute, or one
// scanner, would use up the limit and take the content away from everyone.
@SkipThrottle()
@Controller('public-content')
export class PublicContentController {
  constructor(private readonly editorial: EditorialService) {}

  @Get('categories')
  @Header('Cache-Control', 'no-store')
  categories() {
    return this.editorial.list('categories')
  }

  @Get()
  @Header('Cache-Control', 'no-store')
  catalog() {
    return this.editorial.catalog()
  }

  @Get(':section/:slug')
  @Header('Cache-Control', 'no-store')
  detail(
    @Param('section', new ParseEnumPipe(Section)) section: Section,
    @Param('slug') slug: string
  ) {
    return this.editorial.detail(section, slug)
  }
}

@Controller('editorial')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles('admin')
export class EditorialController {
  constructor(private readonly editorial: EditorialService) {}

  @Get(':kind')
  @Header('Cache-Control', 'private, no-store')
  list(@Param('kind') kind: string) {
    return this.editorial.list(kind)
  }

  @Post(':kind')
  create(@Param('kind') kind: string, @Body() body: unknown) {
    return this.editorial.save(kind, null, body)
  }

  @Put('metadata/:section/:id')
  async metadata(
    @Param('section', new ParseEnumPipe(Section)) section: Section,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown
  ) {
    await this.editorial.updateMetadata(section, id, body)
    return { saved: true }
  }

  @Put(':kind/:id')
  update(
    @Param('kind') kind: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown
  ) {
    return this.editorial.save(kind, id, body)
  }

  @Delete(':kind/:id')
  async remove(@Param('kind') kind: string, @Param('id', ParseUUIDPipe) id: string) {
    await this.editorial.remove(kind, id)
    return { removed: true }
  }
}
