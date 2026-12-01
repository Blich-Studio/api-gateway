import { afterEach, describe, expect, it, vi } from 'vitest'
import { getTokenPrefix, hashToken, randomDelay } from './crypto.util'

describe('crypto utilities', () => {
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it('hashes a token with SHA-256 as 64 hexadecimal characters', () => {
    expect(hashToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    )
    expect(hashToken('abc')).not.toBe(hashToken('abd'))
  })

  it('takes the leading characters of a token as its prefix', () => {
    expect(getTokenPrefix('abcdefgh', 4)).toBe('abcd')
    expect(getTokenPrefix('ab', 4)).toBe('ab')
  })

  it('waits a random time within the given bounds', async () => {
    vi.useFakeTimers()
    vi.spyOn(Math, 'random').mockReturnValue(0.5)
    let done = false
    const waiting = randomDelay(100, 200).then(() => {
      done = true
    })

    await vi.advanceTimersByTimeAsync(149)
    expect(done).toBe(false)
    await vi.advanceTimersByTimeAsync(1)
    await waiting
    expect(done).toBe(true)
  })
})
