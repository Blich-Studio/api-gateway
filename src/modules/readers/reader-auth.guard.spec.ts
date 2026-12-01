import type { ExecutionContext } from '@nestjs/common'
import { describe, expect, it } from 'vitest'
import type { AppConfigService } from '../../common/config'
import { ReaderAuthGuard } from './reader-auth.guard'
import type { ReadersService } from './readers.service'

describe('ReaderAuthGuard without key configuration', () => {
  const guard = new ReaderAuthGuard({} as AppConfigService, {} as ReadersService)
  const context = (authorization?: string) =>
    ({
      switchToHttp: () => ({ getRequest: () => ({ headers: { authorization } }) }),
    }) as unknown as ExecutionContext

  it('still answers READER_AUTH_REQUIRED for a missing or malformed header', async () => {
    for (const header of [undefined, 'Basic abc']) {
      await expect(guard.canActivate(context(header))).rejects.toMatchObject({
        code: 'READER_AUTH_REQUIRED',
        status: 401,
      })
    }
  })

  it('answers a platform failure, not "signed out", for a bearer token it cannot check', async () => {
    await expect(guard.canActivate(context('Bearer anything'))).rejects.toMatchObject({
      code: 'READER_SIGN_IN_UNAVAILABLE',
      status: 503,
    })
  })
})
