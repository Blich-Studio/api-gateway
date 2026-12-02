import { describe, expect, it, vi } from 'vitest'
import { ReaderAuthRequiredError } from '../../common/errors'
import { ReadersController } from './readers.controller'
import type { ReadersService } from './readers.service'

describe('ReadersController me', () => {
  const principal = { readerId: '7f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f11' }
  const controllerWith = (findReader: ReadersService['findReader']) =>
    new ReadersController({ findReader } as unknown as ReadersService)

  it('returns the reader the token names', async () => {
    const reader = { id: principal.readerId, displayName: 'Ada Reader', avatarUrl: null, isStaff: false }
    const findReader = vi.fn().mockResolvedValue(reader)
    await expect(controllerWith(findReader).me(principal as never)).resolves.toEqual(reader)
    expect(findReader).toHaveBeenCalledWith(principal.readerId)
  })

  it('answers as signed out when the reader was deleted after the guard admitted the token', async () => {
    const findReader = vi.fn().mockResolvedValue(null)
    await expect(controllerWith(findReader).me(principal as never)).rejects.toBeInstanceOf(
      ReaderAuthRequiredError
    )
  })
})

describe('ReadersController exchange', () => {
  it('hands the service the token and the typed display name, and nothing else', async () => {
    const exchange = vi.fn().mockResolvedValue({ access_token: 'a', refresh_token: 'r', reader: {} })
    const controller = new ReadersController({ exchange } as unknown as ReadersService)
    await controller.exchange({ idToken: 'token', displayName: 'Ada' } as never, {} as never)
    await controller.exchange({ idToken: 'token' } as never, {} as never)
    expect(exchange.mock.calls).toEqual([
      ['token', 'Ada'],
      ['token', undefined],
    ])
  })
})
