import { type CanActivate, type ExecutionContext, Injectable } from '@nestjs/common'
import { createRemoteJWKSet, jwtVerify, type JWTPayload } from 'jose'
import { AppConfigService } from '../../common/config'
import { ReaderAuthRequiredError, ReaderSignInUnavailableError } from '../../common/errors'
import type { CurrentReaderPrincipal } from './current-reader.decorator'
import { isTokenFault } from './firebase-token.verifier'
import { READER_TOKEN_AUDIENCE, READER_TOKEN_ROLE } from './reader-token.issuer'
import { ReadersService } from './readers.service'

interface ReaderRequest {
  headers: { authorization?: string }
  reader?: CurrentReaderPrincipal
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * Admits a signed-in reader and nothing else.
 * Note: reader and CMS tokens are signed with the same key, so the audience check
 * is the separation between them. No route may accept both.
 *
 * @example
 * @UseGuards(ReaderAuthGuard)
 * create(@CurrentReader() reader: CurrentReaderPrincipal) { ... }
 */
@Injectable()
export class ReaderAuthGuard implements CanActivate {
  private readonly jwks?: ReturnType<typeof createRemoteJWKSet>
  private readonly issuer?: string

  constructor(
    appConfig: AppConfigService,
    private readonly readers: ReadersService
  ) {
    const { jwksUrl, jwtIssuer } = appConfig
    if (jwksUrl && jwtIssuer) {
      this.jwks = createRemoteJWKSet(new URL(jwksUrl))
      this.issuer = jwtIssuer
    }
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<ReaderRequest>()
    const header = request.headers.authorization
    if (!header?.startsWith('Bearer ')) {
      throw new ReaderAuthRequiredError()
    }
    // Missing key configuration is ours to fix; it must not read as "signed out".
    if (!this.jwks || !this.issuer) {
      throw new ReaderSignInUnavailableError()
    }

    let payload: JWTPayload
    try {
      const verified = await jwtVerify(header.substring(7), this.jwks, {
        algorithms: ['RS256'],
        issuer: this.issuer,
        audience: READER_TOKEN_AUDIENCE,
      })
      ;({ payload } = verified)
    } catch (error) {
      // A token that fails a check is the caller's; an unreachable key set is ours
      // and must not be answered as "signed out".
      if (isTokenFault(error)) throw new ReaderAuthRequiredError()
      throw new ReaderSignInUnavailableError()
    }

    // The audience claim may be a list; a reader token names this audience alone.
    if (
      payload.aud !== READER_TOKEN_AUDIENCE ||
      payload.role !== READER_TOKEN_ROLE ||
      typeof payload.sub !== 'string' ||
      !UUID.test(payload.sub)
    ) {
      throw new ReaderAuthRequiredError()
    }

    let exists: boolean
    try {
      exists = (await this.readers.findReader(payload.sub)) !== null
    } catch {
      throw new ReaderSignInUnavailableError()
    }
    if (!exists) throw new ReaderAuthRequiredError()

    request.reader = { readerId: payload.sub }
    return true
  }
}
