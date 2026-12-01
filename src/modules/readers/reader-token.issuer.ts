import { Injectable, Logger } from '@nestjs/common'
import { z } from 'zod'
import { AppConfigService } from '../../common/config'
import { ReaderSignInUnavailableError } from '../../common/errors'

// Note: both values are constants and must never be taken from a request. The
// audience is what keeps reader tokens out of every CMS route.
export const READER_TOKEN_AUDIENCE = 'blich-reader'
export const READER_TOKEN_ROLE = 'reader'

const TOKEN_REQUEST_TIMEOUT_MS = 5000
// jwks-service refuses display names longer than this.
const TOKEN_DISPLAY_NAME_MAX_LENGTH = 120

const TokenResponseSchema = z.object({ token: z.string().min(1) })

/**
 * Asks jwks-service to sign a reader token.
 * Note: this repeats the call in AuthService.issueToken on purpose, so CMS login
 * is not touched. Every failure here is a platform failure.
 */
@Injectable()
export class ReaderTokenIssuer {
  private readonly logger = new Logger(ReaderTokenIssuer.name)

  constructor(private readonly appConfig: AppConfigService) {}

  async issue(reader: { id: string; displayName: string }): Promise<string> {
    const { jwksTokenEndpoint, jwksTokenApiKey } = this.appConfig
    if (!jwksTokenEndpoint || !jwksTokenApiKey) {
      this.logger.error('Reader token issuance is not configured')
      throw new ReaderSignInUnavailableError()
    }

    const controller = new AbortController()
    const timeout = setTimeout(() => {
      controller.abort()
    }, TOKEN_REQUEST_TIMEOUT_MS)

    try {
      const response = await fetch(jwksTokenEndpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-api-key': jwksTokenApiKey,
        },
        body: JSON.stringify({
          sub: reader.id,
          role: READER_TOKEN_ROLE,
          displayName: Array.from(reader.displayName)
            .slice(0, TOKEN_DISPLAY_NAME_MAX_LENGTH)
            .join(''),
          audience: READER_TOKEN_AUDIENCE,
        }),
        signal: controller.signal,
      })

      if (!response.ok) {
        this.logger.error(`Token signer refused a reader token: status=${response.status}`)
        throw new ReaderSignInUnavailableError()
      }

      const parsed = TokenResponseSchema.safeParse(await response.json())
      if (!parsed.success) {
        this.logger.error('Token signer returned an unexpected response')
        throw new ReaderSignInUnavailableError()
      }
      return parsed.data.token
    } catch (error) {
      if (error instanceof ReaderSignInUnavailableError) throw error
      const reason = error instanceof Error ? error.name : 'unknown'
      this.logger.error(`Token signer is unreachable: ${reason}`)
      throw new ReaderSignInUnavailableError()
    } finally {
      clearTimeout(timeout)
    }
  }
}
