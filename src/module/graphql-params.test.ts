import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { graphql } from 'graphql';
import {
  OrbitFactory,
  Module,
  UseGuards,
  Headers,
  Ip,
  HostParam,
  Session,
  Req,
  Res,
  createParamDecorator,
} from '@galaxy-stack/orbit-core';
import { Resolver, Query } from '../decorators';
import { Context, Args } from '../decorators/param.decorators';
import { SchemaBuilder } from '../schema/schema-builder';
import { GraphQLModule, GraphQLHandler } from './graphql.module';
import { GRAPHQL_RUNTIME_KEY } from './graphql-enhancers';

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
// Common Orbit parameter decorators on GraphQL resolvers
// ---------------------------------------------------------------------------

interface ParamSnapshot {
  headers: Record<string, string>;
  foo: string | undefined;
  ip: string;
  host: any;
  hostProp: any;
  hostname: any;
  sub: any;
  reqIsRequest: boolean;
  url: string;
  sessionA: Record<string, any>;
  sessionB: Record<string, any>;
  sessionSame: boolean;
  sessionWasEmpty: boolean;
}

@Resolver()
class ParamResolver {
  @Query(() => String)
  probe(
    @Args('tag', { nullable: true }) tag: string | undefined,
    @Context() _ctx: any,
    @Headers() headers: Record<string, string>,
    @Headers('X-Foo') foo: string | undefined,
    @Ip() ip: string,
    @HostParam() host: any,
    @HostParam('host') hostProp: any,
    @HostParam('hostname') hostname: any,
    @HostParam('sub') sub: any,
    @Req() req: any,
    @Session() sessionA: Record<string, any>,
    @Session() sessionB: Record<string, any>
  ): string {
    const snapshot: ParamSnapshot = {
      headers,
      foo,
      ip,
      host,
      hostProp,
      hostname,
      sub,
      reqIsRequest: req instanceof Request,
      url: req.url,
      sessionA,
      sessionB,
      sessionSame: sessionA === sessionB,
      sessionWasEmpty: Object.keys(sessionA).length === 0,
    };
    // Mutating the session must not leak into a later request.
    sessionA.touched = tag;
    return JSON.stringify(snapshot);
  }

  @Query(() => String)
  sessionCheck(@Session() session: Record<string, any>) {
    return JSON.stringify(session);
  }

  @Query(() => String)
  resHeader(@Res() res: any) {
    res.header('x-custom', 'yes');
    return 'with-header';
  }
}

const customContextDecorator = createParamDecorator((data: any, ctx: any) => {
  const http = ctx.switchToHttp();
  return {
    data,
    type: ctx.getType(),
    url: ctx.getRequest().url,
    cls: ctx.getClass().name,
    handler: ctx.getHandler().name,
    argsLen: ctx.getArgs().length,
    arg2Keys: Object.keys(ctx.getArgByIndex(2)).sort(),
    httpReqIsReq: http.getRequest() === ctx.getRequest(),
    httpResHasHeader: typeof http.getResponse().header === 'function',
    getNextType: typeof http.getNext(),
    rpcData: ctx.switchToRpc().getData(),
    rpcCtxIsObj: typeof ctx.switchToRpc().getContext() === 'object',
    wsPattern: ctx.switchToWs().getPattern(),
    wsData: ctx.switchToWs().getData(),
  };
});

const runtimeMetaDecorator = createParamDecorator((_data: any, ctx: any) => {
  const rawContext = ctx.getArgByIndex(2);
  const descriptor = Object.getOwnPropertyDescriptor(rawContext, GRAPHQL_RUNTIME_KEY);
  return {
    contextKeys: Object.keys(rawContext).sort(),
    hasRuntime: descriptor !== undefined,
    runtimeEnumerable: descriptor?.enumerable,
  };
});

function CustomContext(data?: any): ParameterDecorator {
  return customContextDecorator(data);
}

function RuntimeMeta(): ParameterDecorator {
  return runtimeMetaDecorator();
}

@Resolver()
class ContextResolver {
  @Query(() => String)
  custom(@CustomContext('tag') value: any) {
    return JSON.stringify(value);
  }

  @Query(() => String)
  meta(@RuntimeMeta() value: any) {
    return JSON.stringify(value);
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [ParamResolver],
    }),
  ],
})
class ParamModule {}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [ContextResolver],
    }),
  ],
})
class ContextModule {}

describe('GraphQL parameter decorators', () => {
  test('@Headers resolves lowercase maps and case-insensitive single headers', async () => {
    await withApp(ParamModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post(
        '{ probe }',
        {
          host: 'sub.example.com',
          'x-api-key': 'key-1',
          'x-foo': 'FOO',
          'x-forwarded-for': '9.9.9.9, 10.0.0.1',
          'x-other': 'other',
        },
        'http://admin.example.com/graphql'
      ));
      expect(res.status).toBe(200);
      const parsed = JSON.parse((await res.json()).data.probe) as ParamSnapshot;

      expect(parsed.headers).toMatchObject({
        'content-type': 'application/json',
        host: 'sub.example.com',
        'x-api-key': 'key-1',
        'x-foo': 'FOO',
        'x-forwarded-for': '9.9.9.9, 10.0.0.1',
        'x-other': 'other',
      });
      expect(parsed.foo).toBe('FOO');
    });
  });

  test('@Ip, @HostParam, @Req and @Session follow the HTTP decorator contract', async () => {
    await withApp(ParamModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post(
        '{ probe }',
        { host: 'sub.example.com', 'x-forwarded-for': '9.9.9.9, 10.0.0.1' },
        'http://admin.example.com/graphql'
      ));
      const parsed = JSON.parse((await res.json()).data.probe) as ParamSnapshot;

      expect(parsed.ip).toBe('9.9.9.9');
      // URL hostname wins for HostParam()/HostParam('host')
      expect(parsed.host).toBe('admin.example.com');
      expect(parsed.hostProp).toBe('admin.example.com');
      // HostParam('hostname') prefers the Host header
      expect(parsed.hostname).toBe('sub.example.com');
      // HostParam('sub') takes the first URL hostname label, not the Host header
      expect(parsed.sub).toBe('admin');
      expect(parsed.reqIsRequest).toBe(true);
      expect(parsed.url).toBe('http://admin.example.com/graphql');
      expect(parsed.sessionWasEmpty).toBe(true);
      expect(parsed.sessionSame).toBe(true);
      // The resolver mutated sessionA.touched above; that mutation is only
      // visible inside this request, never through the response body.
      expect((parsed.sessionA as any).touched).toBeUndefined();

      // Without X-Forwarded-For the IP is "unknown"; without a Host header the
      // "hostname" property falls back to the URL hostname.
      const plain = await h.handle(post('{ probe }', {}, 'http://admin.example.com/graphql'));
      const plainParsed = JSON.parse((await plain.json()).data.probe) as ParamSnapshot;
      expect(plainParsed.ip).toBe('unknown');
      expect(plainParsed.hostname).toBe('admin.example.com');
    });
  });

  test('@Session data is fresh per request', async () => {
    await withApp(ParamModule, async ({ handler }) => {
      const h = await handler();

      // First request mutates its session inside the resolver; a second request
      // must start from a clean object.
      const first = await (await h.handle(post('{ probe(tag: "one") }'))).json();
      expect(JSON.parse(first.data.probe).sessionWasEmpty).toBe(true);
      const afterMutation = await (await h.handle(post('{ sessionCheck }'))).json();
      expect(JSON.parse(afterMutation.data.sessionCheck)).toEqual({});
    });
  });

  test('@Session sees a session written earlier in the same request (e.g. by a guard)', async () => {
    let seedCounter = 0;
    const seedSession = {
      canActivate: (ctx: any) => {
        ctx.switchToHttp().getRequest().__session = { seed: 'from-guard-' + ++seedCounter };
        return true;
      },
    };

    @Resolver()
    class SessionGuardResolver {
      @Query(() => String)
      @UseGuards(seedSession)
      read(@Session() session: Record<string, any>) {
        return JSON.stringify(session);
      }
    }

    @Module({
      imports: [
        GraphQLModule.forRoot({
          path: '/graphql',
          playground: false,
          resolvers: [SessionGuardResolver],
        }),
      ],
    })
    class SessionGuardModule {}

    await withApp(SessionGuardModule, async ({ handler }) => {
      const h = await handler();
      const first = await (await h.handle(post('{ read }'))).json();
      expect(JSON.parse(first.data.read)).toEqual({ seed: 'from-guard-1' });
      // Each request gets a fresh session object: the guard's second write does
      // not accumulate onto the previous request's state.
      const second = await (await h.handle(post('{ read }'))).json();
      expect(JSON.parse(second.data.read)).toEqual({ seed: 'from-guard-2' });
    });
  });

  test('@Res buffers response headers onto the GraphQL response', async () => {
    await withApp(ParamModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ resHeader }'));
      expect(res.status).toBe(200);
      expect(res.headers.get('x-custom')).toBe('yes');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('content-type')).toContain('application/json');
      expect(await res.json()).toEqual({ data: { resHeader: 'with-header' } });
    });
  });
});

// ---------------------------------------------------------------------------
// createParamDecorator context and runtime metadata
// ---------------------------------------------------------------------------

describe('GraphQL createParamDecorator context', () => {
  test('exposes a GraphQL-flavored ExecutionContext with HTTP/RPC/WS adapters', async () => {
    await withApp(ContextModule, async ({ handler }) => {
      const h = await handler();
      const res = await h.handle(post('{ custom }', {}, 'http://admin.example.com/graphql'));
      expect(res.status).toBe(200);
      const body = await res.json();
      const value = JSON.parse(body.data.custom);
      expect(value).toEqual({
        data: 'tag',
        type: 'graphql',
        url: 'http://admin.example.com/graphql',
        cls: 'ContextResolver',
        handler: 'custom',
        argsLen: 4,
        arg2Keys: ['loaders', 'request'],
        httpReqIsReq: true,
        httpResHasHeader: true,
        getNextType: 'function',
        rpcData: {},
        rpcCtxIsObj: true,
        wsPattern: 'custom',
        wsData: {},
      });
    });
  });

  test('context exposes user context keys but hides the runtime symbol from enumeration', async () => {
    @Module({
      imports: [
        GraphQLModule.forRoot({
          path: '/graphql',
          playground: false,
          context: () => ({ tenant: 'acme' }),
          resolvers: [ContextResolver],
        }),
      ],
    })
    class TenantContextModule {}

    await withApp(TenantContextModule, async ({ handler }) => {
      const h = await handler();
      const body = await (await h.handle(post('{ meta }'))).json();
      const value = JSON.parse(body.data.meta);
      expect(value.contextKeys).toEqual(['loaders', 'request', 'tenant']);
      expect(value.hasRuntime).toBe(true);
      expect(value.runtimeEnumerable).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// Raw graphql() execution with contextValue.request
// ---------------------------------------------------------------------------

@Resolver()
class RawParamR {
  @Query(() => String)
  headers(@Headers('x-foo') foo: string | undefined, @Headers() all: Record<string, string>) {
    return JSON.stringify({ foo, all });
  }

  @Query(() => String)
  custom(@CustomContext('raw') value: any) {
    return JSON.stringify(value);
  }
}

function buildRawSchema() {
  const builder = new SchemaBuilder();
  builder.addResolver(new RawParamR());
  return builder.build();
}

describe('GraphQL parameter decorators: raw graphql() execution', () => {
  test('resolves @Headers and createParamDecorator from contextValue.request', async () => {
    const schema = buildRawSchema();
    const contextValue = {
      request: new Request('http://raw.local/graphql', { headers: { 'x-foo': 'RAW' } }),
    };

    const headers = JSON.parse(JSON.stringify(await graphql({
      schema,
      source: '{ headers }',
      contextValue,
    })));
    const parsedHeaders = JSON.parse(headers.data.headers);
    expect(parsedHeaders.foo).toBe('RAW');
    expect(parsedHeaders.all['x-foo']).toBe('RAW');

    const custom = JSON.parse(JSON.stringify(await graphql({
      schema,
      source: '{ custom }',
      contextValue,
    })));
    const value = JSON.parse(custom.data.custom);
    expect(value.data).toBe('raw');
    expect(value.type).toBe('graphql');
    expect(value.cls).toBe('RawParamR');
    expect(value.url).toBe('http://raw.local/graphql');
  });

  test('@Req alone (without any other Orbit param) still resolves', async () => {
    @Resolver()
    class ReqOnlyResolver {
      @Query(() => String)
      who(@Req() req: any) {
        return req.url;
      }
    }
    @Module({
      imports: [
        GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ReqOnlyResolver] }),
      ],
    })
    class ReqOnlyModule {}

    await withApp(ReqOnlyModule, async ({ handler }) => {
      const h = await handler();
      const body = await (await h.handle(post('{ who }', {}, 'http://req.local/graphql'))).json();
      expect(body.data.who).toBe('http://req.local/graphql');
    });
  });
});
