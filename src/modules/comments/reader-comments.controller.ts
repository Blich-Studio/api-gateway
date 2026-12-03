import { Body, Controller, Post, Res, UseGuards } from '@nestjs/common'
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger'
import type { Response } from 'express'
import { ReaderCommentRateLimitedError } from '../../common/errors'
import { CurrentReader, type CurrentReaderPrincipal } from '../readers/current-reader.decorator'
import { ReaderAuthGuard } from '../readers/reader-auth.guard'
import { CommentsService } from './comments.service'
import { ReaderCommentDto, type CommentResponse } from './dto/comment.dto'

// Comment writes by signed-in website readers. Every route here is behind
// ReaderAuthGuard and nothing else: a CMS token is refused, and no route in the
// gateway accepts both kinds of token.
// Note: no per-route throttle by address. Every call arrives from the website
// server's address, so writes are limited per reader inside the service.
@ApiTags('reader-comments')
@Controller('reader-comments')
@UseGuards(ReaderAuthGuard)
@ApiBearerAuth()
export class ReaderCommentsController {
  constructor(private readonly commentsService: CommentsService) {}

  @Post()
  @ApiOperation({ summary: 'Post a comment or a one-level reply as the signed-in reader' })
  @ApiResponse({ status: 201, description: 'Stored as approved; returns the comment' })
  @ApiResponse({ status: 400, description: 'Invalid body, or COMMENT_PARENT_INVALID' })
  @ApiResponse({ status: 401, description: 'READER_AUTH_REQUIRED' })
  @ApiResponse({ status: 404, description: 'COMMENT_TARGET_NOT_FOUND' })
  @ApiResponse({ status: 429, description: 'READER_COMMENT_RATE_LIMITED, with Retry-After' })
  async create(
    @Body() dto: ReaderCommentDto,
    @CurrentReader() reader: CurrentReaderPrincipal,
    @Res({ passthrough: true }) response: Response
  ): Promise<CommentResponse> {
    try {
      return await this.commentsService.createForReader(reader.readerId, dto)
    } catch (error) {
      if (error instanceof ReaderCommentRateLimitedError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds))
      }
      throw error
    }
  }
}
