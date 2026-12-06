import { SkipThrottle } from '@nestjs/throttler'
import {
  Controller,
  Get,
  Post,
  Put,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  ParseUUIDPipe,
  Inject,
} from '@nestjs/common'
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger'
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard'
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard'
import { RolesGuard } from '../auth/guards/roles.guard'
import { Roles } from '../auth/decorators/roles.decorator'
import { CurrentUser } from '../auth/decorators/current-user.decorator'
import { CommentsService } from './comments.service'
import {
  CreateCommentDto,
  UpdateCommentDto,
  CommentQueryDto,
  ModerationQueryDto,
} from './dto/comment.dto'
import { POSTGRES_CLIENT, type PostgresClient } from '../database/postgres.module'

interface AuthUser {
  userId: string
  email: string
}

// Note: the three writes below are for CMS accounts with the writer or admin role
// only. A website reader writes through `reader-comments`, with a reader token;
// an account with the reader role cannot write a comment at all.
@ApiTags('comments')
@Controller('comments')
export class CommentsController {
  constructor(
    private readonly commentsService: CommentsService,
    @Inject(POSTGRES_CLIENT) private readonly db: PostgresClient
  ) {}

  // Not counted by the address-keyed limit, for the same reason as the public
  // content reads: the website reads this list for every visitor as one caller.
  @Get()
  @SkipThrottle()
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get all comments' })
  @ApiResponse({ status: 200, description: 'Returns paginated comments' })
  async findAll(@Query() query: CommentQueryDto, @CurrentUser() user?: AuthUser) {
    return this.commentsService.findAll(query, user?.userId)
  }

  // Note: declared before `:id`, or `moderation` would be read as a comment id.
  @Get('moderation')
  @Roles('admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List every comment and reply for moderation (admin only)' })
  @ApiResponse({ status: 200, description: 'Returns a flat, paginated list with the author kind' })
  @ApiResponse({ status: 403, description: 'Forbidden - admin only' })
  async findForModeration(@Query() query: ModerationQueryDto) {
    return this.commentsService.findForModeration(query)
  }

  @Get(':id')
  @UseGuards(OptionalJwtAuthGuard)
  @ApiOperation({ summary: 'Get a comment by ID' })
  @ApiResponse({ status: 200, description: 'Returns the comment' })
  @ApiResponse({ status: 404, description: 'Comment not found' })
  async findById(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user?: AuthUser) {
    return this.commentsService.findById(id, user?.userId)
  }

  @Post()
  @Roles('writer', 'admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a new comment (writer or admin CMS account)' })
  @ApiResponse({ status: 201, description: 'Comment created successfully' })
  @ApiResponse({ status: 400, description: 'Invalid request' })
  async create(@Body() dto: CreateCommentDto, @CurrentUser() user: AuthUser) {
    return this.commentsService.create(dto, user.userId)
  }

  @Put(':id')
  @Roles('writer', 'admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update a comment (own comments or admin)' })
  @ApiResponse({ status: 200, description: 'Comment updated successfully' })
  @ApiResponse({ status: 403, description: 'You can only edit your own comments' })
  @ApiResponse({ status: 404, description: 'Comment not found' })
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateCommentDto,
    @CurrentUser() user: AuthUser
  ) {
    const roleResult = await this.db.query('SELECT role FROM users WHERE id = $1', [user.userId])
    const isAdmin = roleResult.rows[0]?.role === 'admin'
    return this.commentsService.update(id, dto, user.userId, isAdmin)
  }

  @Delete(':id')
  @Roles('writer', 'admin')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Delete a comment (own comments or admin)' })
  @ApiResponse({ status: 200, description: 'Comment deleted successfully' })
  @ApiResponse({ status: 403, description: 'You can only delete your own comments' })
  @ApiResponse({ status: 404, description: 'Comment not found' })
  async delete(@Param('id', ParseUUIDPipe) id: string, @CurrentUser() user: AuthUser) {
    const roleResult = await this.db.query('SELECT role FROM users WHERE id = $1', [user.userId])
    const isAdmin = roleResult.rows[0]?.role === 'admin'
    await this.commentsService.delete(id, user.userId, isAdmin)
    return { message: 'Comment deleted successfully' }
  }
}
