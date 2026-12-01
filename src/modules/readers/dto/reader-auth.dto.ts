import { createZodDto } from 'nestjs-zod'
import { z } from 'zod'

const ReaderExchangeSchema = z.object({
  idToken: z.string().min(1, 'Sign-in token is required').max(8192),
})

const ReaderRefreshTokenSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required').max(512),
})

export class ReaderExchangeDto extends createZodDto(ReaderExchangeSchema) {}
export class ReaderRefreshTokenDto extends createZodDto(ReaderRefreshTokenSchema) {}
