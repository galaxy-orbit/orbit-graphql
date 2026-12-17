import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { graphql, GraphQLError } from 'graphql';
import {
  OrbitFactory,
  Module,
  Injectable,
  Inject,
  Scope,
  Container,
  OrbitApplication,
  APP_GUARD,
  APP_INTERCEPTOR,
  UseGuards,
  UseInterceptors,
  HttpException,
  NotFoundException,
  ConflictException,
  Req,
  Res,
} from '@galaxy-stack/orbit-core';
import { REQUEST } from '@galaxy-stack/orbit-common';
import { JwtAuthGuard } from '@galaxy-stack/orbit-auth';
import { Resolver, Query, ObjectType, Field } from '../decorators';
import { SchemaBuilder } from '../schema/schema-builder';
import { GraphQLModule, GraphQLHandler } from './graphql.module';
import type { GraphQLExecutionContext } from './graphql-enhancers';

// ---------------------------------------------------------------------------
// Feature detection: these tests run both in the monorepo (against local
// sources) and in the standalone repo CI (against the published npm packages).
// ---------------------------------------------------------------------------

@Module({})
class FeatureProbeModule {}

async function detectAppRegistration(): Promise<boolean> {
  const app = await OrbitFactory.create(FeatureProbeModule, { logger: false });
  try {
    return app.getContainer().has(OrbitApplication);
  } finally {
    await app.close();
  }
}

async function detectScopeFix(): Promise<boolean> {
  @Injectable()
  class RequestDepProbe {
    constructor(@Inject(REQUEST) public req: any) {}
  }
  const container = new Container();
  container.register(RequestDepProbe);
  try {
    // Public single-argument getEffectiveScope (core >= 0.3.1). Older cores
    // expose a private two-argument helper that throws here.
    const scope = (container as any).getEffectiveScope(RequestDepProbe);
    return scope === Scope.REQUEST;
  } catch {
    return false;
  }
}

const HAS_APP_REGISTRATION = await detectAppRegistration();
const HAS_SCOPE_FIX = await detectScopeFix();

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

interface AppContext {
  app: any;
  container: any;
  handler: () => Promise<GraphQLHandler>;
}

async function withApp<T>(module: any, fn: (ctx: AppContext) => Promise<T>): Promise<T> {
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
// Multiple APP_GUARD providers
// ---------------------------------------------------------------------------

const multiGuardLog: string[] = [];

@Injectable()
class MultiGuardOne {
  canActivate() {
    multiGuardLog.push('g1');
    return true;
  }
}

@Injectable()
class MultiGuardTwo {
  canActivate() {
    multiGuardLog.push('g2');
    return true;
  }
}

@Resolver()
class MultiGuardResolver {
  @Query(() => String)
  greet() {
    return 'hello';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [MultiGuardResolver],
    }),
  ],
  providers: [
    { provide: APP_GUARD, useClass: MultiGuardOne },
    { provide: APP_GUARD, useClass: MultiGuardTwo },
  ],
})
class MultiGuardModule {}

describe('GraphQL enhancers: APP_GUARD collection', () => {
  test('every APP_GUARD provider runs in registration order', async () => {
    multiGuardLog.length = 0;
    await withApp(MultiGuardModule, async ({ app, handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ greet }'));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { greet: 'hello' } });
      expect(multiGuardLog).toEqual(['g1', 'g2']);
      expect(app.getGlobalEnhancers().tokens.guards).toEqual(['APP_GUARD#0', 'APP_GUARD#1']);
    });
  });
});

// ---------------------------------------------------------------------------
// Guard / interceptor ordering (options -> class -> method)
// ---------------------------------------------------------------------------

const orderLog: string[] = [];
let capturedGuardContext: any;

const classGuard = {
  canActivate(ctx: any) {
    orderLog.push('class');
    const http = ctx.switchToHttp();
    capturedGuardContext = {
      type: ctx.getType(),
      cls: ctx.getClass().name,
      handler: ctx.getHandler().name,
      url: ctx.getRequest().url,
      responseHeaderFn: typeof ctx.getResponse().header,
      nextType: typeof http.getNext(),
      switchToHttpRequest: http.getRequest() === ctx.getRequest(),
    };
    return true;
  },
};
const methodGuard = {
  canActivate() {
    orderLog.push('method');
    return true;
  },
};
const optionsGuard = {
  canActivate() {
    orderLog.push('options');
    return true;
  },
};
const optionsInterceptor = {
  async intercept(_ctx: any, next: any) {
    orderLog.push('i-opt-before');
    const value = await next.handle();
    orderLog.push('i-opt-after');
    return value;
  },
};
const classInterceptor = {
  async intercept(_ctx: any, next: any) {
    orderLog.push('i-class-before');
    const value = await next.handle();
    orderLog.push('i-class-after');
    return value;
  },
};
const methodInterceptor = {
  async intercept(_ctx: any, next: any) {
    orderLog.push('i-method-before');
    const value = await next.handle();
    orderLog.push('i-method-after');
    return value;
  },
};

@Resolver()
@UseGuards(classGuard)
@UseInterceptors(classInterceptor)
class OrderedResolver {
  @Query(() => String)
  @UseGuards(methodGuard)
  @UseInterceptors(methodInterceptor)
  ordered() {
    orderLog.push('resolver');
    return 'ok';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [OrderedResolver],
      guards: [optionsGuard],
      interceptors: [optionsInterceptor],
    }),
  ],
})
class OrderedModule {}

describe('GraphQL enhancers: ordering', () => {
  test('guards run options -> class -> method; interceptors wrap in options -> class -> method order', async () => {
    orderLog.length = 0;
    capturedGuardContext = undefined;
    await withApp(OrderedModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ ordered }'));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { ordered: 'ok' } });
      expect(orderLog).toEqual([
        'options',
        'class',
        'method',
        'i-opt-before',
        'i-class-before',
        'i-method-before',
        'resolver',
        'i-method-after',
        'i-class-after',
        'i-opt-after',
      ]);
    });
    expect(capturedGuardContext).toEqual({
      type: 'graphql',
      cls: 'OrderedResolver',
      handler: 'ordered',
      url: 'http://localhost/graphql',
      responseHeaderFn: 'function',
      nextType: 'function',
      switchToHttpRequest: true,
    });
  });
});

// ---------------------------------------------------------------------------
// APP_GUARD / APP_INTERCEPTOR combined with options + resolver enhancers
// ---------------------------------------------------------------------------

const comboLog: string[] = [];

@Injectable()
class ComboAppGuard {
  canActivate() {
    comboLog.push('app-token-guard');
    return true;
  }
}

@Injectable()
class ComboAppInterceptor {
  async intercept(_ctx: any, next: any) {
    comboLog.push('app-token-int-before');
    const value = await next.handle();
    comboLog.push('app-token-int-after');
    return value;
  }
}

const comboOptionsGuard = {
  canActivate() {
    comboLog.push('options-guard');
    return true;
  },
};
const comboClassGuard = {
  canActivate() {
    comboLog.push('class-guard');
    return true;
  },
};
const comboMethodGuard = {
  canActivate() {
    comboLog.push('method-guard');
    return true;
  },
};
const comboOptionsInt = {
  async intercept(_ctx: any, next: any) {
    comboLog.push('options-int-before');
    const value = await next.handle();
    comboLog.push('options-int-after');
    return value;
  },
};
const comboClassInt = {
  async intercept(_ctx: any, next: any) {
    comboLog.push('class-int-before');
    const value = await next.handle();
    comboLog.push('class-int-after');
    return value;
  },
};
const comboMethodInt = {
  async intercept(_ctx: any, next: any) {
    comboLog.push('method-int-before');
    const value = await next.handle();
    comboLog.push('method-int-after');
    return value;
  },
};

@Resolver()
@UseGuards(comboClassGuard)
@UseInterceptors(comboClassInt)
class ComboResolver {
  @Query(() => String)
  @UseGuards(comboMethodGuard)
  @UseInterceptors(comboMethodInt)
  combo() {
    comboLog.push('resolver');
    return 'combo-ok';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [ComboResolver],
      guards: [comboOptionsGuard],
      interceptors: [comboOptionsInt],
    }),
  ],
  providers: [
    { provide: APP_GUARD, useClass: ComboAppGuard },
    { provide: APP_INTERCEPTOR, useClass: ComboAppInterceptor },
  ],
})
class ComboModule {}

const useGuard1 = {
  canActivate() {
    comboLog.push('use-guard-1');
    return true;
  },
};
const useGuard2 = {
  canActivate() {
    comboLog.push('use-guard-2');
    return true;
  },
};
const useInt1 = {
  async intercept(_ctx: any, next: any) {
    comboLog.push('use-int-1-before');
    const value = await next.handle();
    comboLog.push('use-int-1-after');
    return value;
  },
};
const useInt2 = {
  async intercept(_ctx: any, next: any) {
    comboLog.push('use-int-2-before');
    const value = await next.handle();
    comboLog.push('use-int-2-after');
    return value;
  },
};

describe('GraphQL enhancers: APP_* + options + resolver', () => {
  test('APP_GUARD/APP_INTERCEPTOR run before options and resolver enhancers', async () => {
    comboLog.length = 0;
    await withApp(ComboModule, async ({ app, handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ combo }'));
      expect(await res.json()).toEqual({ data: { combo: 'combo-ok' } });
      expect(comboLog).toEqual([
        'app-token-guard',
        'options-guard',
        'class-guard',
        'method-guard',
        'app-token-int-before',
        'options-int-before',
        'class-int-before',
        'method-int-before',
        'resolver',
        'method-int-after',
        'class-int-after',
        'options-int-after',
        'app-token-int-after',
      ]);
      expect(app.getGlobalEnhancers().tokens).toMatchObject({
        guards: ['APP_GUARD#0'],
        interceptors: ['APP_INTERCEPTOR#0'],
      });
    });
  });

  test.skipIf(!HAS_APP_REGISTRATION)(
    'useGlobalGuards/useGlobalInterceptors run after APP_* tokens and before options guards',
    async () => {
      comboLog.length = 0;
      await withApp(ComboModule, async ({ app, handler }) => {
        app.useGlobalGuards(useGuard1, useGuard2);
        app.useGlobalInterceptors(useInt1, useInt2);
        const h = await handler();
        const res = await h.handle(post('{ combo }'));
        expect(await res.json()).toEqual({ data: { combo: 'combo-ok' } });
        expect(comboLog).toEqual([
          'app-token-guard',
          'use-guard-1',
          'use-guard-2',
          'options-guard',
          'class-guard',
          'method-guard',
          'app-token-int-before',
          'use-int-1-before',
          'use-int-2-before',
          'options-int-before',
          'class-int-before',
          'method-int-before',
          'resolver',
          'method-int-after',
          'class-int-after',
          'options-int-after',
          'use-int-2-after',
          'use-int-1-after',
          'app-token-int-after',
        ]);
      });
    }
  );

  test.skipIf(!HAS_APP_REGISTRATION)(
    'app.useGlobalGuards({ canActivate: () => false }) blocks GraphQL fields',
    async () => {
      @Resolver()
      class GlobalDeniedResolver {
        @Query(() => String, { nullable: true })
        openField() {
          return 'ok';
        }
      }
      @Module({
        imports: [
          GraphQLModule.forRoot({
            path: '/graphql',
            playground: false,
            resolvers: [GlobalDeniedResolver],
          }),
        ],
      })
      class GlobalDeniedModule {}

      await withApp(GlobalDeniedModule, async ({ app, handler }) => {
        app.useGlobalGuards({ canActivate: () => false });
        const h = await handler();
        const res = await h.handle(post('{ openField }'));
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.data).toEqual({ openField: null });
        expect(body.errors[0].message).toBe('Forbidden resource');
        expect(body.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });
      });
    }
  );
});

// ---------------------------------------------------------------------------
// Options guards: instances, DI classes and container tokens
// ---------------------------------------------------------------------------

const formLog: string[] = [];

class FormDep {
  name = 'dep';
}

@Injectable()
class FormDiGuard {
  constructor(private dep: FormDep) {}
  canActivate() {
    formLog.push('di:' + this.dep.name);
    return true;
  }
}

const FORM_TOKEN = Symbol('GRAPHQL_FORM_TOKEN');
const formInstanceGuard = {
  canActivate() {
    formLog.push('inst');
    return true;
  },
};
const formTokenGuard = {
  canActivate() {
    formLog.push('token');
    return true;
  },
};

@Resolver()
class FormResolver {
  @Query(() => String)
  form() {
    return 'form-ok';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [FormResolver],
      guards: [formInstanceGuard, FormDiGuard, FORM_TOKEN],
    }),
  ],
  providers: [FormDep, { provide: FORM_TOKEN, useValue: formTokenGuard }],
})
class FormModule {}

const reqGuardLog: string[] = [];

@Injectable()
class ReqGuardDep {
  tag = 'dep';
}

@Injectable()
class PerRequestDiGuard {
  constructor(
    private dep: ReqGuardDep,
    @Inject(REQUEST) private req: any
  ) {}
  canActivate() {
    reqGuardLog.push('req:' + (new URL(this.req.url).search || ''));
    return true;
  }
}

@Injectable()
class DiOnlyGuard {
  constructor(private dep: ReqGuardDep) {}
  canActivate() {
    reqGuardLog.push('di-opt:' + this.dep.tag);
    return true;
  }
}

@Resolver()
class ReqGuardResolver {
  @Query(() => String)
  hello() {
    return 'hi';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [ReqGuardResolver],
      guards: [DiOnlyGuard, PerRequestDiGuard],
    }),
  ],
  providers: [ReqGuardDep],
})
class ReqGuardModule {}

describe('GraphQL enhancers: module-level guards option', () => {
  test('accepts guard instances, injectable classes (DI) and container tokens in order', async () => {
    formLog.length = 0;
    await withApp(FormModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ form }'));
      expect(await res.json()).toEqual({ data: { form: 'form-ok' } });
      expect(formLog).toEqual(['inst', 'di:dep', 'token']);
    });
  });

  test.skipIf(!HAS_SCOPE_FIX)(
    'injectable guards depending on REQUEST are instantiated per request',
    async () => {
      reqGuardLog.length = 0;
      await withApp(ReqGuardModule, async ({ handler }) => {
        const h = await handler();
        await (await h.handle(post('{ hello }'))).json();
        await (await h.handle(post('{ hello }', {}, 'http://localhost/graphql?second=1'))).json();
        expect(reqGuardLog).toEqual([
          'di-opt:dep',
          'req:',
          'di-opt:dep',
          'req:?second=1',
        ]);
      });
    }
  );
});

// ---------------------------------------------------------------------------
// forRootAsync
// ---------------------------------------------------------------------------

@Resolver()
class AsyncFactoryResolver {
  @Query(() => String)
  hello() {
    return 'from-factory';
  }
}

@Resolver()
class AsyncGuardedResolver {
  @Query(() => String, { nullable: true })
  guarded() {
    return 'never';
  }
}

describe('GraphQLModule.forRootAsync enhancers', () => {
  test('resolvers returned by useFactory run with guards supplied by the factory', async () => {
    @Module({
      imports: [
        GraphQLModule.forRootAsync({
          useFactory: async () => ({
            path: '/graphql',
            playground: false,
            resolvers: [AsyncFactoryResolver],
          }),
        }),
      ],
    })
    class AsyncModule {}

    await withApp(AsyncModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ hello }'));
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ data: { hello: 'from-factory' } });
    });
  });

  test('factory-supplied guards protect resolver fields', async () => {
    @Module({
      imports: [
        GraphQLModule.forRootAsync({
          useFactory: async () => ({
            path: '/graphql',
            playground: false,
            resolvers: [AsyncGuardedResolver],
            guards: [{ canActivate: () => false }],
          }),
        }),
      ],
    })
    class AsyncGuardedModule {}

    await withApp(AsyncGuardedModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ guarded }'));
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.data).toEqual({ guarded: null });
      expect(body.errors[0].message).toBe('Forbidden resource');
      expect(body.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });
    });
  });
});

// ---------------------------------------------------------------------------
// Raw SchemaBuilder execution (no GraphQLHandler / no container)
// ---------------------------------------------------------------------------

@Resolver()
class RawGuardResolver {
  @Query(() => String, { nullable: true })
  @UseGuards({ canActivate: () => false })
  denied() {
    return 'never';
  }

  @Query(() => String, { nullable: true })
  @UseGuards({
    canActivate: () => {
      throw new HttpException('guard-nope', 402);
    },
  })
  payment() {
    return 'never';
  }

  @Query(() => String, { nullable: true })
  @UseGuards({
    canActivate: () => {
      throw new Error('guard-plain');
    },
  })
  plain() {
    return 'never';
  }

  @Query(() => String, { nullable: true })
  @UseGuards(JwtAuthGuard)
  jwt() {
    return 'never';
  }

  @Query(() => String)
  @UseInterceptors({
    async intercept(_ctx: any, next: any) {
      return 'wrapped:' + (await next.handle());
    },
  })
  wrapped() {
    return 'raw';
  }
}

function rawSchema() {
  const builder = new SchemaBuilder();
  builder.addResolver(new RawGuardResolver());
  return builder.build();
}

describe('GraphQL enhancers: raw graphql() execution', () => {
  test('local @UseGuards run without a GraphQLHandler or DI container', async () => {
    const schema = rawSchema();
    const denied = JSON.parse(JSON.stringify(await graphql({ schema, source: '{ denied }' })));
    expect(denied.data).toEqual({ denied: null });
    expect(denied.errors[0].message).toBe('Forbidden resource');
    expect(denied.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

    const payment = JSON.parse(JSON.stringify(await graphql({ schema, source: '{ payment }' })));
    expect(payment.errors[0].message).toBe('guard-nope');
    expect(payment.errors[0].extensions).toEqual({ code: 'PAYMENT_REQUIRED', statusCode: 402 });

    const plain = JSON.parse(JSON.stringify(await graphql({ schema, source: '{ plain }' })));
    expect(plain.errors[0].message).toBe('guard-plain');
    expect(plain.errors[0].extensions).toBeUndefined();

    const jwt = JSON.parse(JSON.stringify(await graphql({ schema, source: '{ jwt }' })));
    expect(jwt.errors[0].message).toBe('JWT service is not configured');
    expect(jwt.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

    const wrapped = JSON.parse(JSON.stringify(await graphql({ schema, source: '{ wrapped }' })));
    expect(wrapped.data).toEqual({ wrapped: 'wrapped:raw' });
  });
});

// ---------------------------------------------------------------------------
// Errors: HttpException status mapping, extension preservation, interceptors
// ---------------------------------------------------------------------------

@Resolver()
class ErrorMappingResolver {
  @Query(() => String, { nullable: true })
  teapot() {
    throw new HttpException('teapot', 418);
  }

  @Query(() => String, { nullable: true })
  missing() {
    throw new NotFoundException('missing');
  }

  @Query(() => String, { nullable: true })
  conflict() {
    throw new ConflictException('conflict');
  }

  @Query(() => String, { nullable: true })
  payment() {
    throw new HttpException('pay', 402);
  }

  @Query(() => String, { nullable: true })
  plain() {
    throw new Error('plain boom');
  }

  @Query(() => String, { nullable: true })
  preset() {
    const error: any = new Error('preset');
    error.extensions = { code: 'RATE_LIMITED', extra: true };
    throw error;
  }

  @Query(() => String, { nullable: true })
  presetGraphQLError() {
    throw new GraphQLError('mine', { extensions: { code: 'MINE' } });
  }

  @Query(() => String, { nullable: true })
  @UseGuards({
    canActivate: () => {
      const error: any = new HttpException('guard-rate', 429);
      error.extensions = { code: 'RATE_LIMITED', extra: true };
      throw error;
    },
  })
  guardPreset() {
    return 'never';
  }

  @Query(() => String, { nullable: true })
  @UseGuards({
    canActivate: (ctx: any) => {
      ctx.switchToHttp().getResponse().header('x-guard', 'yes');
      return true;
    },
  })
  guardHeader() {
    return 'guard-header-ok';
  }

  @Query(() => String, { nullable: true })
  headerBeforeError(@Res() res: any) {
    res.header('x-before-error', '1');
    throw new NotFoundException('gone');
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [ErrorMappingResolver],
    }),
  ],
})
class ErrorMappingModule {}

describe('GraphQL enhancers: error mapping', () => {
  test('HttpException status codes become GraphQL extensions codes', async () => {
    await withApp(ErrorMappingModule, async ({ handler }) => {
      const h = await handler();
      const run = async (field: string) => {
        const res = await h.handle(post('{ ' + field + ' }'));
        expect(res.status).toBe(200);
        return res.json();
      };

      expect((await run('teapot')).errors[0]).toMatchObject({
        message: 'teapot',
        extensions: { code: 'HTTP_418', statusCode: 418 },
      });
      expect((await run('missing')).errors[0]).toMatchObject({
        message: 'missing',
        extensions: { code: 'NOT_FOUND', statusCode: 404 },
      });
      expect((await run('conflict')).errors[0]).toMatchObject({
        message: 'conflict',
        extensions: { code: 'CONFLICT', statusCode: 409 },
      });
      expect((await run('payment')).errors[0]).toMatchObject({
        message: 'pay',
        extensions: { code: 'PAYMENT_REQUIRED', statusCode: 402 },
      });

      const plain = await run('plain');
      expect(plain.errors[0].message).toBe('plain boom');
      expect(plain.errors[0].extensions).toBeUndefined();
    });
  });

  test('pre-set resolver extensions are preserved verbatim; guard errors gain statusCode', async () => {
    await withApp(ErrorMappingModule, async ({ handler }) => {
      const h = await handler();

      const preset = await (await h.handle(post('{ preset }'))).json();
      expect(preset.errors[0].message).toBe('preset');
      expect(preset.errors[0].extensions).toEqual({ code: 'RATE_LIMITED', extra: true });

      const graphqlError = await (await h.handle(post('{ presetGraphQLError }'))).json();
      expect(graphqlError.errors[0].message).toBe('mine');
      expect(graphqlError.errors[0].extensions).toEqual({ code: 'MINE' });

      const guardPreset = await (await h.handle(post('{ guardPreset }'))).json();
      expect(guardPreset.errors[0].message).toBe('guard-rate');
      expect(guardPreset.errors[0].extensions).toEqual({
        code: 'RATE_LIMITED',
        extra: true,
        statusCode: 429,
      });
    });
  });

  test('guard responses headers are merged into the GraphQL response', async () => {
    await withApp(ErrorMappingModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ guardHeader }'));
      expect(res.status).toBe(200);
      expect(res.headers.get('x-guard')).toBe('yes');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(await res.json()).toEqual({ data: { guardHeader: 'guard-header-ok' } });
    });
  });

  test('@Res() headers set before a thrown error are retained', async () => {
    await withApp(ErrorMappingModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ headerBeforeError }'));
      expect(res.status).toBe(200);
      expect(res.headers.get('x-before-error')).toBe('1');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      const body = await res.json();
      expect(body.data).toEqual({ headerBeforeError: null });
      expect(body.errors[0].message).toBe('gone');
      expect(body.errors[0].extensions).toEqual({ code: 'NOT_FOUND', statusCode: 404 });
    });
  });
});

// ---------------------------------------------------------------------------
// Interceptors
// ---------------------------------------------------------------------------

const interceptorLog: string[] = [];

const chainOuter = {
  async intercept(_ctx: any, next: any) {
    interceptorLog.push('i1-before');
    const value = await next.handle();
    interceptorLog.push('i1-after');
    return 'v?!' + value;
  },
};
const chainInner = {
  async intercept(_ctx: any, next: any) {
    interceptorLog.push('i2-before');
    const value = await next.handle();
    interceptorLog.push('i2-after');
    return value + '!';
  },
};
const wrappingInterceptor = {
  async intercept(ctx: any, next: any) {
    const value = await next.handle();
    ctx.switchToHttp().getResponse().header('x-int', '1');
    return 'r-' + value;
  },
};
const shortCircuitInterceptor = {
  async intercept() {
    return { value: 'short' };
  },
};
const throwingInterceptor = {
  async intercept() {
    throw new HttpException('int-denied', 406);
  },
};

let shortCircuitResolverCalls = 0;

@Resolver()
class InterceptorResolver {
  @Query(() => String)
  @UseInterceptors(chainOuter, chainInner)
  chain() {
    interceptorLog.push('resolver');
    return 'v';
  }

  @Query(() => String)
  @UseInterceptors(wrappingInterceptor)
  wrap() {
    return 'wrap';
  }

  @Query(() => ShortBox)
  @UseInterceptors(shortCircuitInterceptor)
  short() {
    shortCircuitResolverCalls++;
    return { value: 'real' };
  }

  @Query(() => String, { nullable: true })
  @UseInterceptors(throwingInterceptor)
  intercepted() {
    return 'never';
  }
}

@ObjectType()
class ShortBox {
  @Field()
  value!: string;
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [InterceptorResolver],
    }),
  ],
})
class InterceptorModule {}

describe('GraphQL enhancers: interceptors', () => {
  test('interceptors wrap in onion order and can transform the result', async () => {
    interceptorLog.length = 0;
    await withApp(InterceptorModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ chain }'));
      expect(await res.json()).toEqual({ data: { chain: 'v?!v!' } });
      expect(interceptorLog).toEqual([
        'i1-before',
        'i2-before',
        'resolver',
        'i2-after',
        'i1-after',
      ]);
    });
  });

  test('interceptors can write response headers', async () => {
    await withApp(InterceptorModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ wrap }'));
      expect(res.headers.get('x-int')).toBe('1');
      expect(await res.json()).toEqual({ data: { wrap: 'r-wrap' } });
    });
  });

  test('interceptors can short-circuit the resolver', async () => {
    shortCircuitResolverCalls = 0;
    await withApp(InterceptorModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ short { value } }'));
      expect(await res.json()).toEqual({ data: { short: { value: 'short' } } });
      expect(shortCircuitResolverCalls).toBe(0);
    });
  });

  test('interceptor exceptions map to GraphQL extensions', async () => {
    await withApp(InterceptorModule, async ({ handler }) => {
      const h = await handler();
      const body = await (await h.handle(post('{ intercepted }'))).json();
      expect(body.data).toEqual({ intercepted: null });
      expect(body.errors[0].message).toBe('int-denied');
      expect(body.errors[0].extensions).toEqual({ code: 'NOT_ACCEPTABLE', statusCode: 406 });
    });
  });
});

// ---------------------------------------------------------------------------
// @Req / @Res basics on the root query (param decorators have their own file)
// ---------------------------------------------------------------------------

@Resolver()
class ReqResResolver {
  @Query(() => String)
  echo(@Req() req: any, @Res() res: any) {
    res.header('x-req-res', 'seen');
    return new URL(req.url).pathname;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [ReqResResolver],
    }),
  ],
})
class ReqResModule {}

describe('GraphQL enhancers: @Req and @Res', () => {
  test('@Req exposes the HTTP request and @Res buffers response headers', async () => {
    await withApp(ReqResModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ echo }'));
      expect(res.headers.get('x-req-res')).toBe('seen');
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual({ data: { echo: '/graphql' } });
    });
  });
});
