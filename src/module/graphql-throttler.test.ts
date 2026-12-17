import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import {
  OrbitFactory,
  Module,
  Injectable,
  APP_GUARD,
  UseGuards,
} from '@galaxy-stack/orbit-core';
import { Resolver, Query, ResolveField, Subscription, ObjectType, Field } from '../decorators';
import { Context, Parent } from '../decorators/param.decorators';
import { GraphQLModule, GraphQLHandler } from './graphql.module';
import { GraphQLWebSocketServer } from '../subscriptions/websocket-server';
import * as throttlerMod from '@galaxy-stack/orbit-throttler';

// Namespace import keeps this test loadable against throttler 0.1.11, which
// does not export normalizeThrottlerOptions (added in 0.1.12 for named tiers).
const { ThrottlerModule, ThrottlerGuard, Throttle, SkipThrottle } = throttlerMod as any;
const HAS_NAMED = typeof (throttlerMod as any).normalizeThrottlerOptions === 'function';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function post(
  query: string | object,
  headers: Record<string, string> = {},
  url = 'http://localhost/graphql'
): Request {
  return new Request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(typeof query === 'string' ? { query } : query),
  });
}

async function withApp<T>(module: any, fn: (ctx: any) => Promise<T>): Promise<T> {
  const app = await OrbitFactory.create(module, { logger: false });
  try {
    const container = app.getContainer();
    return await fn({
      app,
      container,
      handler: () => container.resolve<GraphQLHandler>('GraphQLHandler'),
    });
  } finally {
    await app.close();
  }
}

// ---------------------------------------------------------------------------
// Flat configuration: @Throttle, @SkipThrottle, class-level and method overrides
// ---------------------------------------------------------------------------

@Resolver()
class FlatThrottleResolver {
  @Query(() => String)
  @Throttle(1, 60)
  tight() {
    return 'tight-ok';
  }

  @Query(() => String)
  open() {
    return 'open-ok';
  }

  @Query(() => String)
  @SkipThrottle()
  skipped() {
    return 'skipped-ok';
  }

  @Query(() => String)
  @SkipThrottle(false)
  notSkipped() {
    return 'not-skipped-ok';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [FlatThrottleResolver] }),
    ThrottlerModule.forRoot({ limit: 2, ttl: 60, errorMessage: 'slow-flat' }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
class FlatThrottleApp {}

@Resolver()
@Throttle(1, 60)
class ClassThrottleResolver {
  @Query(() => String)
  limited() {
    return 'limited-ok';
  }

  @Query(() => String)
  @Throttle(5, 60)
  relaxed() {
    return 'relaxed-ok';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ClassThrottleResolver] }),
    ThrottlerModule.forRoot({ limit: 100, ttl: 60, errorMessage: 'slow-class' }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
class ClassThrottleApp {}

describe('GraphQL throttler: flat configuration', () => {
  test('@Throttle(limit, ttl) overrides module defaults and emits rate limit headers', async () => {
    await withApp(FlatThrottleApp, async ({ handler }) => {
      const h = await handler();

      const first = await h.handle(post('{ tight }'));
      expect(first.status).toBe(200);
      expect(first.headers.get('x-ratelimit-limit')).toBe('1');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(Number(first.headers.get('x-ratelimit-reset'))).toBeGreaterThan(0);
      expect(await first.json()).toEqual({ data: { tight: 'tight-ok' } });

      const second = await h.handle(post('{ tight }'));
      expect(second.status).toBe(200);
      expect(second.headers.get('retry-after')).toBe('60');
      const body = await second.json();
      // Root @Query fields are non-null by default, so the denial bubbles to data
      expect(body.data).toBeNull();
      expect(body.errors[0].message).toBe('slow-flat');
      expect(body.errors[0].path).toEqual(['tight']);
      expect(body.errors[0].extensions).toMatchObject({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
      });
      if (HAS_NAMED) {
        expect(body.errors[0].extensions.throttler).toBe('default');
      }
    });
  });

  test('module defaults apply to undecorated fields', async () => {
    await withApp(FlatThrottleApp, async ({ handler }) => {
      const h = await handler();

      const first = await h.handle(post('{ open }'));
      expect(first.headers.get('x-ratelimit-limit')).toBe('2');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('1');

      const second = await h.handle(post('{ open }'));
      expect(second.headers.get('x-ratelimit-limit')).toBe('2');
      expect(second.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(await second.json()).toEqual({ data: { open: 'open-ok' } });

      const third = await h.handle(post('{ open }'));
      const body = await third.json();
      expect(body.errors[0].message).toBe('slow-flat');
      expect(body.errors[0].extensions).toMatchObject({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
      });
    });
  });

  test('@SkipThrottle() skips the guard; @SkipThrottle(false) keeps throttling', async () => {
    await withApp(FlatThrottleApp, async ({ handler }) => {
      const h = await handler();

      const skipped = await h.handle(post('{ skipped }'));
      expect(skipped.headers.get('x-ratelimit-limit')).toBeNull();
      expect(skipped.headers.get('retry-after')).toBeNull();
      expect(await skipped.json()).toEqual({ data: { skipped: 'skipped-ok' } });

      // @SkipThrottle(false) explicitly opts back in: module limit 2 applies.
      const first = await h.handle(post('{ notSkipped }'));
      expect(first.headers.get('x-ratelimit-limit')).toBe('2');
      expect(await first.json()).toEqual({ data: { notSkipped: 'not-skipped-ok' } });
      const second = await h.handle(post('{ notSkipped }'));
      expect(await second.json()).toEqual({ data: { notSkipped: 'not-skipped-ok' } });
      const third = await h.handle(post('{ notSkipped }'));
      const body = await third.json();
      expect(body.errors[0].message).toBe('slow-flat');
      expect(body.errors[0].extensions).toMatchObject({ code: 'TOO_MANY_REQUESTS', statusCode: 429 });
    });
  });

  test('class-level @Throttle applies to every field; method-level overrides it', async () => {
    await withApp(ClassThrottleApp, async ({ handler }) => {
      const h = await handler();

      const limitedFirst = await h.handle(post('{ limited }'));
      expect(limitedFirst.headers.get('x-ratelimit-limit')).toBe('1');
      expect(limitedFirst.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(await limitedFirst.json()).toEqual({ data: { limited: 'limited-ok' } });

      const limitedSecond = await h.handle(post('{ limited }'));
      const denied = await limitedSecond.json();
      expect(denied.errors[0].message).toBe('slow-class');
      expect(denied.errors[0].extensions).toMatchObject({ code: 'TOO_MANY_REQUESTS', statusCode: 429 });

      const relaxed = await h.handle(post('{ relaxed }'));
      expect(relaxed.headers.get('x-ratelimit-limit')).toBe('5');
      expect(relaxed.headers.get('x-ratelimit-remaining')).toBe('4');
      expect(await relaxed.json()).toEqual({ data: { relaxed: 'relaxed-ok' } });
    });
  });
});

// ---------------------------------------------------------------------------
// Module-level guards option: [ThrottlerGuard]
// ---------------------------------------------------------------------------

@Resolver()
class OptionsThrottleResolver {
  @Query(() => String)
  open() {
    return 'open';
  }

  @Query(() => String)
  @Throttle(5, 60)
  relaxed() {
    return 'relaxed';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [OptionsThrottleResolver],
      guards: [ThrottlerGuard],
    }),
    ThrottlerModule.forRoot({ limit: 2, ttl: 60, errorMessage: 'slow-options' }),
  ],
})
class OptionsThrottleApp {}

describe('GraphQL throttler: module guards option', () => {
  test('ThrottlerGuard runs when listed in GraphQLModule guards and resolves from DI', async () => {
    await withApp(OptionsThrottleApp, async ({ handler }) => {
      const h = await handler();

      const first = await h.handle(post('{ open }'));
      expect(first.headers.get('x-ratelimit-limit')).toBe('2');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('1');
      expect(await first.json()).toEqual({ data: { open: 'open' } });

      const relaxed = await h.handle(post('{ relaxed }'));
      expect(relaxed.headers.get('x-ratelimit-limit')).toBe('5');
      expect(relaxed.headers.get('x-ratelimit-remaining')).toBe('4');

      const second = await h.handle(post('{ open }'));
      expect(await second.json()).toEqual({ data: { open: 'open' } });
      const third = await h.handle(post('{ open }'));
      const body = await third.json();
      expect(body.errors[0].message).toBe('slow-options');
      expect(body.errors[0].extensions).toMatchObject({ code: 'TOO_MANY_REQUESTS', statusCode: 429 });
    });
  });
});

// ---------------------------------------------------------------------------
// ResolveField throttling is isolated per field
// ---------------------------------------------------------------------------

@ObjectType()
class ThrottledBox {
  @Field()
  id!: string;

  @Field({ nullable: true })
  note?: string | null;
}

@Resolver(() => ThrottledBox)
class ThrottledBoxResolver {
  @Query(() => ThrottledBox)
  @Throttle(100, 60)
  box() {
    return { id: 'b1', note: 'n' };
  }

  @ResolveField('note')
  @Throttle(1, 60)
  note(@Parent() parent: ThrottledBox) {
    return parent.note;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ThrottledBoxResolver] }),
    ThrottlerModule.forRoot({ limit: 100, ttl: 60, errorMessage: 'slow-field' }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
class ThrottledBoxApp {}

describe('GraphQL throttler: ResolveField isolation', () => {
  test('field-level @Throttle uses its own key and does not consume the root field budget', async () => {
    await withApp(ThrottledBoxApp, async ({ handler }) => {
      const h = await handler();

      const first = await h.handle(post('{ box { id note } }'));
      expect(first.headers.get('x-ratelimit-limit')).toBe('1');
      expect(first.headers.get('x-ratelimit-remaining')).toBe('0');
      expect(await first.json()).toEqual({ data: { box: { id: 'b1', note: 'n' } } });

      const second = await h.handle(post('{ box { id note } }'));
      expect(second.headers.get('retry-after')).toBe('60');
      const denied = await second.json();
      expect(denied.data).toEqual({ box: { id: 'b1', note: null } });
      expect(denied.errors[0].message).toBe('slow-field');
      expect(denied.errors[0].path).toEqual(['box', 'note']);
      expect(denied.errors[0].extensions).toMatchObject({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
      });
      if (HAS_NAMED) {
        expect(denied.errors[0].extensions.throttler).toBe('default');
      }

      // Only the root field runs: its own 100-request budget (3rd hit).
      const rootOnly = await h.handle(post('{ box { id } }'));
      expect(rootOnly.headers.get('x-ratelimit-limit')).toBe('100');
      expect(rootOnly.headers.get('x-ratelimit-remaining')).toBe('97');
      expect(await rootOnly.json()).toEqual({ data: { box: { id: 'b1' } } });
    });
  });
});

// ---------------------------------------------------------------------------
// WebSocket subscriptions: throttling
// ---------------------------------------------------------------------------

interface FakeSocket {
  readyState: number;
  sent: any[];
  addEventListener: (type: string, fn: (payload?: any) => void) => void;
  emit: (type: string, payload?: any) => void;
  send: (raw: string) => void;
  close: () => void;
}

function createFakeSocket(): FakeSocket {
  const listeners: Record<string, Array<(payload?: any) => void>> = {};
  const socket: FakeSocket = {
    readyState: 1,
    sent: [],
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    emit(type, payload) {
      for (const fn of listeners[type] || []) fn(payload);
    },
    send(raw) {
      socket.sent.push(JSON.parse(raw));
    },
    close() {},
  };
  return socket;
}

async function runWs(server: GraphQLWebSocketServer, query: string): Promise<any[]> {
  const socket = createFakeSocket();
  server.handleConnection(socket, new Request('ws://localhost'));
  socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: {} }) });
  await sleep(12);
  socket.emit('message', { data: JSON.stringify({ type: 'start', id: '1', payload: { query } }) });
  const deadline = Date.now() + 700;
  while (Date.now() < deadline && !socket.sent.some((m: any) => m.type === 'complete' && m.id === '1')) {
    await sleep(8);
  }
  return socket.sent.filter((m: any) => m.id === '1' && (m.type === 'data' || m.type === 'error')).map((m: any) => m.payload);
}

@Resolver()
class WsThrottleResolver {
  @Query(() => String)
  hello() {
    return 'hi';
  }

  @Subscription(() => String, { name: 'throttledTick' })
  @Throttle(1, 60)
  throttledTick() {
    return (async function* () {
      yield 'tick';
    })();
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [WsThrottleResolver] }),
    ThrottlerModule.forRoot({ limit: 100, ttl: 60, errorMessage: 'slow-ws' }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
class WsThrottleApp {}

describe('GraphQL throttler: WebSocket subscriptions', () => {
  test('@Throttle on a @Subscription is enforced at subscribe time', async () => {
    await withApp(WsThrottleApp, async ({ handler }) => {
      const h = await handler();
      const schema = h.getSchema();
      const server = new GraphQLWebSocketServer({
        schema,
        onConnect: () => ({ request: new Request('ws://localhost') }),
      });

      const first = await runWs(server, 'subscription { throttledTick }');
      expect(first).toEqual([{ data: { throttledTick: 'tick' } }]);

      const second = await runWs(server, 'subscription { throttledTick }');
      expect(second).toHaveLength(1);
      expect(second[0].errors[0].message).toBe('slow-ws');
      expect(second[0].errors[0].path).toEqual(['throttledTick']);
      expect(second[0].errors[0].extensions).toMatchObject({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
      });
      if (HAS_NAMED) {
        expect(second[0].errors[0].extensions.throttler).toBe('default');
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Named / multiple throttlers (throttler >= 0.1.12)
// ---------------------------------------------------------------------------

@Resolver()
class NamedThrottleResolver {
  @Query(() => String)
  @Throttle(1, 60)
  flat() {
    return 'flat-ok';
  }

  @Query(() => String)
  open() {
    return 'open-ok';
  }

  @Query(() => String)
  @SkipThrottle({ short: true })
  skipShort() {
    return 'skip-short-ok';
  }

  @Query(() => String)
  @Throttle({ short: { limit: (ctx: any) => (ctx.getRequest().headers.get('x-plan') === 'pro' ? 5 : 1), ttl: 60 } })
  plan() {
    return 'plan-ok';
  }
}

const namedKeyGenerator = (ctx: any, suffix?: string) =>
  'k:' + (suffix || 'default') + ':' + (ctx.getRequest().headers.get('x-tenant') || 'anon');

const namedErrorMessage = (_ctx: any, retryAfter: number, detail?: any) =>
  'slow:' + detail?.throttler + ':' + retryAfter;

function namedConfig(): any {
  return {
    throttlers: [
      { name: 'short', ttl: 60, limit: 2 },
      { name: 'long', ttl: 120, limit: 5 },
    ],
    keyGenerator: namedKeyGenerator,
    errorMessage: namedErrorMessage,
  };
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [NamedThrottleResolver] }),
    ThrottlerModule.forRoot(namedConfig()),
  ],
  providers: [{ provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
class NamedThrottleApp {}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [NamedThrottleResolver],
      guards: [ThrottlerGuard],
    }),
    ThrottlerModule.forRoot(namedConfig()),
  ],
})
class NamedOptionsThrottleApp {}

function expectHeaders(
  response: Response,
  expected: Record<string, string | null>
): void {
  for (const [name, value] of Object.entries(expected)) {
    expect(response.headers.get(name)).toBe(value);
  }
}

describe.skipIf(!HAS_NAMED)('GraphQL throttler: named tiers', () => {
  test('flat @Throttle applies to every named tier; default open tracks each tier', async () => {
    await withApp(NamedThrottleApp, async ({ handler }) => {
      const h = await handler();
      const tenantA = { 'x-tenant': 'A' };
      const tenantFlat = { 'x-tenant': 'flat' };

      // Flat decorator on a named-only config applies to both tiers.
      const flatFirst = await h.handle(post('{ flat }', tenantFlat));
      expectHeaders(flatFirst, {
        'x-ratelimit-limit-short': '1',
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-limit-long': '1',
        'x-ratelimit-remaining-long': '0',
      });
      expect(await flatFirst.json()).toEqual({ data: { flat: 'flat-ok' } });

      const flatSecond = await h.handle(post('{ flat }', tenantFlat));
      expectHeaders(flatSecond, {
        'x-ratelimit-limit-short': '1',
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-limit-long': null,
        'x-ratelimit-remaining-long': null,
        'retry-after-short': '60',
        'retry-after': '60',
      });
      const flatDenied = await flatSecond.json();
      expect(flatDenied.errors[0].message).toBe('slow:short:60');
      expect(flatDenied.errors[0].extensions).toEqual({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
        throttler: 'short',
      });

      // Default open field: short=2/60 and long=5/120.
      const open1 = await h.handle(post('{ open }', tenantA));
      expectHeaders(open1, {
        'x-ratelimit-limit-short': '2',
        'x-ratelimit-remaining-short': '1',
        'x-ratelimit-limit-long': '5',
        'x-ratelimit-remaining-long': '4',
      });
      const open2 = await h.handle(post('{ open }', tenantA));
      expectHeaders(open2, {
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-remaining-long': '3',
      });
      const open3 = await h.handle(post('{ open }', tenantA));
      // The short tier is evaluated first and rejects before the long tier runs.
      expectHeaders(open3, {
        'x-ratelimit-limit-short': '2',
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-limit-long': null,
        'x-ratelimit-remaining-long': null,
        'retry-after-short': '60',
        'retry-after': '60',
      });
      const openDenied = await open3.json();
      expect(openDenied.errors[0].message).toBe('slow:short:60');
      expect(openDenied.errors[0].extensions).toEqual({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
        throttler: 'short',
      });

      // Separate tenant uses separate keys.
      const tenantB = { 'x-tenant': 'B' };
      const openB = await h.handle(post('{ open }', tenantB));
      expectHeaders(openB, {
        'x-ratelimit-remaining-short': '1',
        'x-ratelimit-remaining-long': '4',
      });

      // @SkipThrottle({ short: true }) skips only the short tier.
      const skipShort = await h.handle(post('{ skipShort }', tenantB));
      expectHeaders(skipShort, {
        'x-ratelimit-limit-short': null,
        'x-ratelimit-remaining-short': null,
        'x-ratelimit-limit-long': '5',
        'x-ratelimit-remaining-long': '3',
      });
      expect(await skipShort.json()).toEqual({ data: { skipShort: 'skip-short-ok' } });
    });
  });

  test('function-valued limit resolves per request', async () => {
    await withApp(NamedThrottleApp, async ({ handler }) => {
      const h = await handler();

      const pro1 = await h.handle(post('{ plan }', { 'x-tenant': 'pro', 'x-plan': 'pro' }));
      expectHeaders(pro1, {
        'x-ratelimit-limit-short': '5',
        'x-ratelimit-remaining-short': '4',
        'x-ratelimit-limit-long': '5',
        'x-ratelimit-remaining-long': '4',
      });
      const pro2 = await h.handle(post('{ plan }', { 'x-tenant': 'pro', 'x-plan': 'pro' }));
      expectHeaders(pro2, { 'x-ratelimit-remaining-short': '3' });

      const free1 = await h.handle(post('{ plan }', { 'x-tenant': 'free', 'x-plan': 'free' }));
      expectHeaders(free1, {
        'x-ratelimit-limit-short': '1',
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-limit-long': '5',
        'x-ratelimit-remaining-long': '4',
      });
      const free2 = await h.handle(post('{ plan }', { 'x-tenant': 'free', 'x-plan': 'free' }));
      expectHeaders(free2, {
        'x-ratelimit-limit-short': '1',
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-limit-long': null,
        'x-ratelimit-remaining-long': null,
        'retry-after-short': '60',
      });
      const denied = await free2.json();
      expect(denied.errors[0].message).toBe('slow:short:60');
      expect(denied.errors[0].extensions).toEqual({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
        throttler: 'short',
      });
    });
  });

  test('named tiers behave the same when ThrottlerGuard is wired via module guards', async () => {
    await withApp(NamedOptionsThrottleApp, async ({ handler }) => {
      const h = await handler();
      const tenant = { 'x-tenant': 'opt' };

      const open1 = await h.handle(post('{ open }', tenant));
      expectHeaders(open1, {
        'x-ratelimit-limit-short': '2',
        'x-ratelimit-remaining-short': '1',
        'x-ratelimit-limit-long': '5',
        'x-ratelimit-remaining-long': '4',
      });
      const open2 = await h.handle(post('{ open }', tenant));
      expectHeaders(open2, {
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-remaining-long': '3',
      });
      const open3 = await h.handle(post('{ open }', tenant));
      expectHeaders(open3, {
        'x-ratelimit-limit-short': '2',
        'x-ratelimit-remaining-short': '0',
        'x-ratelimit-limit-long': null,
        'x-ratelimit-remaining-long': null,
      });
      const denied = await open3.json();
      expect(denied.errors[0].message).toBe('slow:short:60');
      expect(denied.errors[0].extensions).toEqual({
        code: 'TOO_MANY_REQUESTS',
        statusCode: 429,
        retryAfter: 60,
        throttler: 'short',
      });
    });
  });
});
