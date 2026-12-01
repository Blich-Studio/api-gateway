import { createParamDecorator, type ExecutionContext } from '@nestjs/common'

/** What a route behind ReaderAuthGuard receives. Never `userId`: that is a CMS account. */
export interface CurrentReaderPrincipal {
  readerId: string
}

export const CurrentReader = createParamDecorator(
  (_data: unknown, ctx: ExecutionContext): CurrentReaderPrincipal | undefined => {
    const request = ctx.switchToHttp().getRequest<{ reader?: CurrentReaderPrincipal }>()
    return request.reader
  }
)
