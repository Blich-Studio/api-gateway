import { Body, Controller, Get, HttpCode, Post, Res, UseGuards } from '@nestjs/common'
import { ApiBearerAuth, ApiOperation, ApiResponse, ApiTags } from '@nestjs/swagger'
import type { Response } from 'express'
import { ReaderAuthRequiredError, ReaderSignInRateLimitedError } from '../../common/errors'
import { CurrentReader, type CurrentReaderPrincipal } from './current-reader.decorator'
import { ReaderExchangeDto, ReaderRefreshTokenDto } from './dto/reader-auth.dto'
import { ReaderAuthGuard } from './reader-auth.guard'
import { type Reader, type ReaderSessionTokens, ReadersService } from './readers.service'

// Note: no per-route throttle. Every call arrives from the website server's
// address, so the exchange is limited per Firebase identity inside the service
// and these routes keep only the global throttle.
@ApiTags('reader-auth')
@Controller('reader-auth')
export class ReadersController {
  constructor(private readonly readersService: ReadersService) {}

  @Post('exchange')
  @HttpCode(200)
  @ApiOperation({ summary: 'Exchange a Firebase ID token for a reader session' })
  @ApiResponse({ status: 200, description: 'Reader session created' })
  @ApiResponse({
    status: 400,
    description: 'Malformed request, or a display name over 100 characters',
  })
  @ApiResponse({ status: 401, description: 'READER_TOKEN_INVALID' })
  @ApiResponse({
    status: 403,
    description: 'READER_EMAIL_UNVERIFIED or READER_PROVIDER_NOT_ALLOWED',
  })
  @ApiResponse({ status: 422, description: 'READER_NAME_REQUIRED' })
  @ApiResponse({ status: 429, description: 'READER_SIGN_IN_RATE_LIMITED, with Retry-After' })
  @ApiResponse({ status: 503, description: 'READER_SIGN_IN_UNAVAILABLE' })
  async exchange(
    @Body() dto: ReaderExchangeDto,
    @Res({ passthrough: true }) response: Response
  ): Promise<ReaderSessionTokens> {
    try {
      return await this.readersService.exchange(dto.idToken, dto.displayName)
    } catch (error) {
      if (error instanceof ReaderSignInRateLimitedError) {
        response.setHeader('Retry-After', String(error.retryAfterSeconds))
      }
      throw error
    }
  }

  @Post('refresh')
  @HttpCode(200)
  @ApiOperation({ summary: 'Renew a reader session; the refresh token is rotated' })
  @ApiResponse({
    status: 200,
    description: 'New tokens; refresh_token is null when another request already rotated it',
  })
  @ApiResponse({ status: 401, description: 'READER_SESSION_INVALID' })
  async refresh(@Body() dto: ReaderRefreshTokenDto): Promise<ReaderSessionTokens> {
    return this.readersService.refresh(dto.refreshToken)
  }

  @Post('sign-out')
  @HttpCode(200)
  @ApiOperation({ summary: 'End the reader session that owns the presented refresh token' })
  @ApiResponse({ status: 200, description: 'Session ended, or already gone' })
  async signOut(@Body() dto: ReaderRefreshTokenDto): Promise<{ success: true }> {
    return this.readersService.signOut(dto.refreshToken)
  }

  @Get('me')
  @UseGuards(ReaderAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'The signed-in reader' })
  @ApiResponse({ status: 401, description: 'READER_AUTH_REQUIRED' })
  async me(@CurrentReader() principal: CurrentReaderPrincipal): Promise<Reader> {
    const reader = await this.readersService.findReader(principal.readerId)
    if (!reader) throw new ReaderAuthRequiredError()
    return reader
  }
}
