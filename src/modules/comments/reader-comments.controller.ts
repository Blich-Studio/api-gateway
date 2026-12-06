import {
  Body,
  Controller,
  Delete,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Res,
  UseGuards,
} from '@nestjs/common'
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger'
import type { Response } from 'express'
import { ReaderCommentRateLimitedError } from '../../common/errors'
import { CurrentReader, type CurrentReaderPrincipal } from '../readers/current-reader.decorator'
import { ReaderAuthGuard } from '../readers/reader-auth.guard'
import { CommentsService } from './comments.service'
import { ReaderCommentDto, ReaderCommentEditDto, type CommentResponse } from './dto/comment.dto'

// Comment writes by signed-in website readers. Every route here is behind
// ReaderAuthGuard and nothing else: a CMS token is refused, and no route in the
// gateway accepts both kinds of token.
// Note: no per-route throttle by address. Every call arrives from the website
// server's address, so writes are limited per reader inside the service:
// posts counted from the stored comments, edits and deletes in memory.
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
    return this.limited(response, () => this.commentsService.createForReader(reader.readerId, dto))
  }

  @Patch(':id')
  @ApiOperation({ summary: "Change the text of the signed-in reader's own comment" })
  @ApiResponse({ status: 200, description: 'Returns the comment; only the text has changed' })
  @ApiResponse({ status: 400, description: 'Invalid id or body; any field but content is refused' })
  @ApiResponse({ status: 401, description: 'READER_AUTH_REQUIRED' })
  @ApiResponse({
    status: 404,
    description:
      "COMMENT_NOT_FOUND: missing, not the reader's, not approved, or on a page that is no longer published",
  })
  @ApiResponse({ status: 429, description: 'READER_COMMENT_RATE_LIMITED, with Retry-After' })
  async edit(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReaderCommentEditDto,
    @CurrentReader() reader: CurrentReaderPrincipal,
    @Res({ passthrough: true }) response: Response
  ): Promise<CommentResponse> {
    return this.limited(response, () =>
      this.commentsService.updateForReader(reader.readerId, id, dto.content)
    )
  }

  @Delete(':id')
  @HttpCode(204)
  @ApiOperation({ summary: "Delete the signed-in reader's own comment and the replies under it" })
  @ApiResponse({ status: 204, description: 'Deleted' })
  @ApiResponse({ status: 400, description: 'Invalid id' })
  @ApiResponse({ status: 401, description: 'READER_AUTH_REQUIRED' })
  @ApiResponse({
    status: 404,
    description:
      "COMMENT_NOT_FOUND: missing, not the reader's, or not approved (a page no longer published does not stop a delete)",
  })
  @ApiResponse({ status: 429, description: 'READER_COMMENT_RATE_LIMITED, with Retry-After' })
  async remove(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentReader() reader: CurrentReaderPrincipal,
    @Res({ passthrough: true }) response: Response
  ): Promise<void> {
    await this.limited(response, () => this.commentsService.deleteForReader(reader.readerId, id))
  }

  /** Runs a write and, when it is refused for the limit, says how long to wait. */
  private async limited<T>(response: Response, write: () => Promise<T>): Promise<T> {
    try {
      return await write()
    } catch (error) {
      if (error instanceof ReaderCommentRateLimitedError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds))
      }
      throw error
    }
  }
}
