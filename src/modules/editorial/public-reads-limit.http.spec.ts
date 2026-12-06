import { Controller, Get, type INestApplication } from '@nestjs/common'
import { APP_GUARD } from '@nestjs/core'
import { Test } from '@nestjs/testing'
import { ThrottlerGuard, ThrottlerModule } from '@nestjs/throttler'
import request from 'supertest'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { OptionalJwtAuthGuard } from '../auth/guards/optional-jwt-auth.guard'
import { CommentsController } from '../comments/comments.controller'
import { CommentsService } from '../comments/comments.service'
import { POSTGRES_CLIENT } from '../database/postgres.constants'
import { EditorialController, PublicContentController } from './editorial.controller'
import { EditorialService } from './editorial.service'

// The real service needs the database; only the routes are under test here.
vi.mock('./editorial.service', () => ({ EditorialService: class EditorialService {} }))

// The website's server reads content and comment lists for every visitor and
// reaches the gateway as one caller. These reads must not share the
// address-keyed limit, or one busy minute takes the content away from everyone.
const LIMIT = 3

@Controller('limited')
class LimitedController {
  @Get()
  read() {
    return { ok: true }
  }
}

describe('anonymous content reads and the address-keyed limit', () => {
  let app: INestApplication

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({
      imports: [ThrottlerModule.forRoot([{ ttl: 60_000, limit: LIMIT }])],
      controllers: [PublicContentController, CommentsController, LimitedController],
      providers: [
        { provide: APP_GUARD, useClass: ThrottlerGuard },
        {
          provide: EditorialService,
          useValue: {
            catalog: vi.fn().mockResolvedValue({ articles: [] }),
            list: vi.fn().mockResolvedValue([]),
            detail: vi.fn().mockResolvedValue({ slug: 'a' }),
          },
        },
        {
          provide: CommentsService,
          useValue: { findAll: vi.fn().mockResolvedValue({ data: [], meta: {} }) },
        },
        { provide: POSTGRES_CLIENT, useValue: { query: vi.fn() } },
      ],
    })
      // Who is signed in does not matter here: the list is read anonymously.
      .overrideGuard(OptionalJwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile()
    app = moduleRef.createNestApplication()
    await app.init()
  })

  afterAll(async () => {
    await app.close()
  })

  async function statuses(path: string, times: number): Promise<number[]> {
    const seen: number[] = []
    for (let i = 0; i < times; i++) seen.push((await request(app.getHttpServer()).get(path)).status)
    return seen
  }

  it('still refuses other routes above the limit', async () => {
    const seen = await statuses('/limited', LIMIT + 2)
    expect(seen.slice(0, LIMIT)).toEqual(Array(LIMIT).fill(200))
    expect(seen.slice(LIMIT)).toEqual([429, 429])
  })

  it.each(['/public-content', '/public-content/categories', '/public-content/articles/a', '/comments'])(
    'answers %s far above the limit',
    async path => {
      const seen = await statuses(path, LIMIT * 4)
      expect(new Set(seen)).toEqual(new Set([200]))
    }
  )
})

describe('editorial authoring routes', () => {
  const id = '550e8400-e29b-41d4-a716-446655440000'
  const service = {
    list: vi.fn().mockResolvedValue(['row']),
    save: vi.fn().mockResolvedValue({ id }),
    updateMetadata: vi.fn().mockResolvedValue(undefined),
    remove: vi.fn().mockResolvedValue(undefined),
  }
  const controller = new EditorialController(service as unknown as EditorialService)

  it('hands each call to the service with the kind, the id and the body', async () => {
    expect(await controller.list('tags')).toEqual(['row'])
    expect(await controller.create('tags', { name: 'a' })).toEqual({ id })
    expect(service.save).toHaveBeenCalledWith('tags', null, { name: 'a' })
    expect(await controller.update('tags', id, { name: 'b' })).toEqual({ id })
    expect(service.save).toHaveBeenCalledWith('tags', id, { name: 'b' })
    expect(await controller.metadata('articles' as never, id, { seo: {} })).toEqual({ saved: true })
    expect(service.updateMetadata).toHaveBeenCalledWith('articles', id, { seo: {} })
    expect(await controller.remove('tags', id)).toEqual({ removed: true })
    expect(service.remove).toHaveBeenCalledWith('tags', id)
  })
})
