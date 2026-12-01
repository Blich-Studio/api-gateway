import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { AppConfigService } from '../../common/config'
import { ReaderTokenIssuer } from './reader-token.issuer'

describe('ReaderTokenIssuer', () => {
  const fetchMock = vi.fn()
  const config = {
    jwksTokenEndpoint: 'http://signer.invalid/token',
    jwksTokenApiKey: 'signer-key',
  } as AppConfigService
  const reader = { id: '7f0c1c1e-4b56-4a6e-9d70-0d1f3a0f6f11', displayName: 'Ada Reader' }
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('asks for the constant reader audience and role, and sends no email', async () => {
    fetchMock.mockResolvedValue(json({ token: 'signed-reader-token' }))
    await expect(new ReaderTokenIssuer(config).issue(reader)).resolves.toBe('signed-reader-token')

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://signer.invalid/token')
    expect(init.headers['x-api-key']).toBe('signer-key')
    expect(JSON.parse(init.body)).toEqual({
      sub: reader.id,
      role: 'reader',
      displayName: 'Ada Reader',
      audience: 'blich-reader',
    })
  })

  it('cuts an over-long name by character', async () => {
    fetchMock.mockResolvedValue(json({ token: 't' }))
    await new ReaderTokenIssuer(config).issue({ ...reader, displayName: 'x'.repeat(119) + '\u{1F600}\u{1F600}' })
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).displayName).toBe('x'.repeat(119) + '\u{1F600}')
  })

  it('never lets caller-supplied fields change the audience or role', async () => {
    fetchMock.mockResolvedValue(json({ token: 't' }))
    const hostile = { ...reader, audience: 'blich-api', role: 'admin', email: 'x@example.com' }
    await new ReaderTokenIssuer(config).issue(hostile)
    const body = JSON.parse(fetchMock.mock.calls[0][1].body)
    expect(body.audience).toBe('blich-reader')
    expect(body.role).toBe('reader')
    expect(body).not.toHaveProperty('email')
  })

  it.each([
    ['the signer answers 500', () => fetchMock.mockResolvedValue(json({ error: 'down' }, 500))],
    ['the signer answers 401', () => fetchMock.mockResolvedValue(json({ error: 'Unauthorized' }, 401))],
    ['the signer is unreachable', () => fetchMock.mockRejectedValue(new TypeError('fetch failed'))],
    ['the response has no token', () => fetchMock.mockResolvedValue(json({ nope: true }))],
    ['the response is not JSON', () => fetchMock.mockResolvedValue(new Response('<html>'))],
  ])('reports a platform failure when %s', async (_label, arrange) => {
    arrange()
    await expect(new ReaderTokenIssuer(config).issue(reader)).rejects.toMatchObject({
      code: 'READER_SIGN_IN_UNAVAILABLE',
      status: 503,
    })
  })

  it('gives up after five seconds when the signer does not answer', async () => {
    vi.useFakeTimers()
    try {
      fetchMock.mockImplementation(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise((_resolve, reject) => {
            init.signal.addEventListener('abort', () => {
              reject(new DOMException('The operation was aborted', 'AbortError'))
            })
          })
      )
      const outcome = expect(new ReaderTokenIssuer(config).issue(reader)).rejects.toMatchObject({
        code: 'READER_SIGN_IN_UNAVAILABLE',
      })
      await vi.advanceTimersByTimeAsync(5000)
      await outcome
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports a platform failure when the signer is not configured', async () => {
    const issuer = new ReaderTokenIssuer({} as AppConfigService)
    await expect(issuer.issue(reader)).rejects.toMatchObject({ code: 'READER_SIGN_IN_UNAVAILABLE' })
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
