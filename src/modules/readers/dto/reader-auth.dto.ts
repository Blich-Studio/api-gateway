import { createZodDto } from 'nestjs-zod'
import { z } from 'zod'
import {
  DISPLAY_NAME_MAX_LENGTH,
  DISPLAY_NAME_MAX_RAW_LENGTH,
  isDisplayNameTooLong,
} from '../firebase-token.verifier'

const ReaderExchangeSchema = z.object({
  idToken: z.string().min(1, 'Sign-in token is required').max(8192),
  // The name a first-time reader typed when their sign-in carries none. An empty
  // or blank one is not refused here: the exchange answers READER_NAME_REQUIRED.
  displayName: z
    .string()
    .max(DISPLAY_NAME_MAX_RAW_LENGTH)
    .refine(value => !isDisplayNameTooLong(value), {
      message: `Display name must be at most ${DISPLAY_NAME_MAX_LENGTH} characters`,
    })
    .optional(),
})

const ReaderRefreshTokenSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required').max(512),
})

export class ReaderExchangeDto extends createZodDto(ReaderExchangeSchema) {}
export class ReaderRefreshTokenDto extends createZodDto(ReaderRefreshTokenSchema) {}
