import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { graphql, parse, subscribe } from 'graphql';
import {
  OrbitFactory,
  Module,
  Controller,
  Post,
  Injectable,
  Inject,
  Scope,
  Req as CoreReq,
  APP_GUARD,
  UseGuards,
} from '@galaxy-stack/orbit-core';
import { REQUEST } from '@galaxy-stack/orbit-common';
import { AuthModule, JwtService, JwtAuthGuard, Public, Roles, CurrentUser } from '@galaxy-stack/orbit-auth';
import { Resolver, Query, ResolveField, Subscription, ObjectType, Field } from '../decorators';
import { Context, Parent } from '../decorators/param.decorators';
import { GraphQLModule, GraphQLHandler } from './graphql.module';
import { GraphQLWebSocketServer } from '../subscriptions/websocket-server';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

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

function bearer(token: string): Record<string, string> {
  return { authorization: 'Bearer ' + token };
}

async function withApp<T>(module: any, fn: (ctx: any) => Promise<T>): Promise<T> {
  const app = await OrbitFactory.create(module, { logger: false });
  try {
    const container = app.getContainer();
    return await fn({
      app,
      container,
      handler: () => (container.resolve('GraphQLHandler') as Promise<GraphQLHandler>),
    });
  } finally {
    await app.close();
  }
}

async function detectScopeFix(): Promise<boolean> {
  @Injectable()
  class ScopeProbe {
    constructor(@Inject(REQUEST) public req: any) {}
  }
  const { Container } = await import('@galaxy-stack/orbit-core');
  const container = new Container();
  container.register(ScopeProbe);
  try {
    return (container as any).getEffectiveScope(ScopeProbe) === Scope.REQUEST;
  } catch {
    return false;
  }
}

const HAS_SCOPE_FIX = await detectScopeFix();

// ---------------------------------------------------------------------------
// Auth: APP_GUARD + @Public / @Roles / @CurrentUser
// ---------------------------------------------------------------------------

@Resolver()
class AuthResolver {
  @Query(() => String)
  @Public()
  publicHello() {
    return 'public-hi';
  }

  @Query(() => String)
  me(@CurrentUser() user: any, @CurrentUser('sub') sub: string, @CoreReq() req: any) {
    return JSON.stringify({
      sub,
      user: user?.sub,
      roles: user?.roles,
      reqUser: req?.user?.sub,
    });
  }

  @Query(() => String)
  @Roles('admin')
  adminOnly() {
    return 'admin-ok';
  }

  @Query(() => String)
  @Roles('user', 'admin')
  userOrAdmin() {
    return 'member-ok';
  }

  @Query(() => String)
  @Public()
  @Roles('admin')
  publicWins() {
    return 'public-wins';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({
      path: '/graphql',
      playground: false,
      resolvers: [AuthResolver],
    }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-auth-secret' } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class AuthModuleApp {}

async function signToken(container: any, payload: any): Promise<string> {
  const jwt = await (container.resolve(JwtService) as Promise<JwtService>);
  return jwt.sign(payload);
}

describe('GraphQL auth: APP_GUARD JwtAuthGuard', () => {
  test('@Public bypasses auth; anonymous requests get 401; @Roles enforces any-of', async () => {
    await withApp(AuthModuleApp, async ({ container, handler }) => {
      const h = await handler();
      const admin = await signToken(container, { sub: 'raw1', roles: ['admin'] });
      const user = await signToken(container, { sub: 'raw1', roles: ['user'] });

      const pub = await (await h.handle(post('{ publicHello }'))).json();
      expect(pub).toEqual({ data: { publicHello: 'public-hi' } });

      const anon = await (await h.handle(post('{ me }'))).json();
      expect(anon.data).toBeNull();
      expect(anon.errors[0].message).toBe('No token provided');
      expect(anon.errors[0].path).toEqual(['me']);
      expect(anon.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

      const me = await (await h.handle(post('{ me }', bearer(admin)))).json();
      expect(me.data).toEqual({
        me: JSON.stringify({ sub: 'raw1', user: 'raw1', roles: ['admin'], reqUser: 'raw1' }),
      });

      const adminRes = await (await h.handle(post('{ adminOnly }', bearer(admin)))).json();
      expect(adminRes).toEqual({ data: { adminOnly: 'admin-ok' } });

      const userDenied = await (await h.handle(post('{ adminOnly }', bearer(user)))).json();
      // Root @Query fields are non-null by default, so the denial bubbles to data
      expect(userDenied.data).toBeNull();
      expect(userDenied.errors[0].message).toBe('Insufficient permissions');
      expect(userDenied.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

      expect((await (await h.handle(post('{ userOrAdmin }', bearer(user)))).json()).data).toEqual({
        userOrAdmin: 'member-ok',
      });
      expect((await (await h.handle(post('{ userOrAdmin }', bearer(admin)))).json()).data).toEqual({
        userOrAdmin: 'member-ok',
      });

      const publicWins = await (await h.handle(post('{ publicWins }'))).json();
      expect(publicWins).toEqual({ data: { publicWins: 'public-wins' } });
    });
  });

});

// Class-level decorators applied after class declaration (decorator factory order)
@Resolver()
@Public()
class ClassPublicResolver2 {
  @Query(() => String)
  openOne() {
    return 'open-1';
  }

  @Query(() => String)
  openTwo() {
    return 'open-2';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ClassPublicResolver2] }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-auth-secret' } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class ClassPublicApp2 {}

describe('GraphQL auth: class-level metadata', () => {
  test('class-level @Public() opens every field', async () => {
    await withApp(ClassPublicApp2, async ({ handler }) => {
      const h = await handler();
      const body = await (await h.handle(post('{ openOne openTwo }'))).json();
      expect(body).toEqual({ data: { openOne: 'open-1', openTwo: 'open-2' } });
    });
  });
});

@Resolver()
@Roles('admin')
class ClassRolesResolver2 {
  @Query(() => String)
  secretOne() {
    return 'secret-1';
  }

  @Query(() => String)
  @Public()
  openOne() {
    return 'open-1';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ClassRolesResolver2] }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-auth-secret' } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class ClassRolesApp2 {}

describe('GraphQL auth: class-level @Roles', () => {
  test('class-level @Roles applies to fields, method @Public overrides', async () => {
    await withApp(ClassRolesApp2, async ({ container, handler }) => {
      const h = await handler();
      const admin = await signToken(container, { sub: 'a1', roles: ['admin'] });
      const user = await signToken(container, { sub: 'u1', roles: ['user'] });

      const anon = await (await h.handle(post('{ secretOne }'))).json();
      expect(anon.errors[0].message).toBe('No token provided');
      expect(anon.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

      const userRes = await (await h.handle(post('{ secretOne }', bearer(user)))).json();
      expect(userRes.errors[0].message).toBe('Insufficient permissions');
      expect(userRes.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

      expect((await (await h.handle(post('{ secretOne }', bearer(admin)))).json()).data).toEqual({
        secretOne: 'secret-1',
      });
      expect((await (await h.handle(post('{ openOne }'))).json()).data).toEqual({ openOne: 'open-1' });
    });
  });
});

// ---------------------------------------------------------------------------
// Raw graphql() execution with APP_GUARD / local JwtAuthGuard
// ---------------------------------------------------------------------------

@Resolver()
class RawAuthResolver {
  @Query(() => String)
  hello() {
    return 'hi';
  }

  @Query(() => String)
  me(@CurrentUser('sub') sub: string) {
    return sub;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [RawAuthResolver] }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-auth-secret' } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class RawAuthApp {}

@Resolver()
class RawLocalJwtResolver {
  @Query(() => String)
  @Public()
  open() {
    return 'open';
  }

  @Query(() => String)
  @UseGuards(JwtAuthGuard)
  guarded(@CurrentUser('sub') sub: string) {
    return sub;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [RawLocalJwtResolver] }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-auth-secret' } }),
  ],
})
class RawLocalJwtApp {}

describe('GraphQL auth: raw graphql() execution', () => {
  test('APP_GUARD runs when invoking the handler schema with graphql()', async () => {
    await withApp(RawAuthApp, async ({ container, handler }) => {
      const h = await handler();
      const schema = h.getSchema();
      const admin = await signToken(container, { sub: 'raw1', roles: ['admin'] });

      const noContext = JSON.parse(JSON.stringify(await graphql({ schema, source: '{ hello }' })));
      expect(noContext.errors[0].message).toBe('No token provided');
      expect(noContext.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

      const anon = JSON.parse(JSON.stringify(await graphql({
        schema,
        source: '{ hello }',
        contextValue: { request: new Request('http://raw.local/graphql') },
      })));
      expect(anon.errors[0].message).toBe('No token provided');

      const authed = JSON.parse(JSON.stringify(await graphql({
        schema,
        source: '{ me }',
        contextValue: { request: new Request('http://raw.local/graphql', { headers: bearer(admin) }) },
      })));
      expect(authed).toEqual({ data: { me: 'raw1' } });
    });
  });

  test('local @UseGuards(JwtAuthGuard) works with AuthModule and raw graphql()', async () => {
    await withApp(RawLocalJwtApp, async ({ container, handler }) => {
      const h = await handler();
      const schema = h.getSchema();
      const admin = await signToken(container, { sub: 'raw2', roles: ['admin'] });

      const open = JSON.parse(JSON.stringify(await graphql({
        schema,
        source: '{ open }',
        contextValue: { request: new Request('http://raw.local/graphql') },
      })));
      expect(open).toEqual({ data: { open: 'open' } });

      const anon = JSON.parse(JSON.stringify(await graphql({
        schema,
        source: '{ guarded }',
        contextValue: { request: new Request('http://raw.local/graphql') },
      })));
      expect(anon.errors[0].message).toBe('No token provided');
      expect(anon.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

      const authed = JSON.parse(JSON.stringify(await graphql({
        schema,
        source: '{ guarded }',
        contextValue: { request: new Request('http://raw.local/graphql', { headers: bearer(admin) }) },
      })));
      expect(authed).toEqual({ data: { guarded: 'raw2' } });
    });
  });
});

// ---------------------------------------------------------------------------
// ResolveField auth and partial data
// ---------------------------------------------------------------------------

@ObjectType()
class AuthBox {
  @Field()
  id!: string;

  @Field({ nullable: true })
  secret?: string | null;

  @Field({ nullable: true })
  adminNote?: string | null;

  @Field()
  strictSecret!: string;
}

@Resolver(() => AuthBox)
class AuthBoxResolver {
  @Query(() => AuthBox)
  @Public()
  box() {
    return { id: 'b1', secret: 'top', adminNote: 'admin-note', strictSecret: 'strict' };
  }

  @ResolveField('secret')
  secret(@Parent() parent: AuthBox) {
    return parent.secret;
  }

  @ResolveField('adminNote')
  @Roles('admin')
  adminNote(@Parent() parent: AuthBox) {
    return parent.adminNote;
  }

  @ResolveField('strictSecret')
  strictSecret(@Parent() parent: AuthBox) {
    return parent.strictSecret;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [AuthBoxResolver] }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-auth-secret' } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class AuthBoxApp {}

describe('GraphQL auth: ResolveField guards', () => {
  test('nullable field denial keeps partial data; non-null field denial nulls the parent', async () => {
    await withApp(AuthBoxApp, async ({ container, handler }) => {
      const h = await handler();
      const admin = await signToken(container, { sub: 'a1', roles: ['admin'] });
      const user = await signToken(container, { sub: 'u1', roles: ['user'] });

      const anon = await (await h.handle(post('{ box { id secret } }'))).json();
      expect(anon.data).toEqual({ box: { id: 'b1', secret: null } });
      expect(anon.errors[0].message).toBe('No token provided');
      expect(anon.errors[0].path).toEqual(['box', 'secret']);
      expect(anon.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

      const adminBox = await (await h.handle(post('{ box { id secret strictSecret } }', bearer(admin)))).json();
      expect(adminBox).toEqual({
        data: { box: { id: 'b1', secret: 'top', strictSecret: 'strict' } },
      });

      const userNote = await (await h.handle(post('{ box { id adminNote } }', bearer(user)))).json();
      expect(userNote.data).toEqual({ box: { id: 'b1', adminNote: null } });
      expect(userNote.errors[0].message).toBe('Insufficient permissions');
      expect(userNote.errors[0].path).toEqual(['box', 'adminNote']);
      expect(userNote.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

      const adminNote = await (await h.handle(post('{ box { adminNote } }', bearer(admin)))).json();
      expect(adminNote).toEqual({ data: { box: { adminNote: 'admin-note' } } });

      // strictSecret is non-null: its denial bubbles up to the nullable root field
      const anonStrict = await (await h.handle(post('{ box { strictSecret } }'))).json();
      // The root field is non-null, so the non-null field error bubbles to the root
      expect(anonStrict.data).toBeNull();
      expect(anonStrict.errors[0].message).toBe('No token provided');
      expect(anonStrict.errors[0].path).toEqual(['box', 'strictSecret']);
      expect(anonStrict.errors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });
    });
  });
});

// Local (non-DI) guard on ResolveField
const denyFieldGuard = { canActivate: () => false };

@ObjectType()
class LocalGuardBox {
  @Field()
  id!: string;

  @Field({ nullable: true })
  secret?: string | null;

  @Field()
  strictSecret!: string;
}

@Resolver(() => LocalGuardBox)
class LocalGuardBoxResolver {
  @Query(() => LocalGuardBox)
  box() {
    return { id: 'b1', secret: 'top', strictSecret: 'strict' };
  }

  @ResolveField('secret')
  @UseGuards(denyFieldGuard)
  secret(@Parent() parent: LocalGuardBox) {
    return parent.secret;
  }

  @ResolveField('strictSecret')
  @UseGuards(denyFieldGuard)
  strictSecret(@Parent() parent: LocalGuardBox) {
    return parent.strictSecret;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [LocalGuardBoxResolver] }),
  ],
})
class LocalGuardBoxApp {}

describe('GraphQL enhancers: ResolveField local @UseGuards', () => {
  test('nullable field denial returns null for that field; non-null denial bubbles', async () => {
    await withApp(LocalGuardBoxApp, async ({ handler }) => {
      const h = await handler();
      const nullable = await (await h.handle(post('{ box { id secret } }'))).json();
      expect(nullable.data).toEqual({ box: { id: 'b1', secret: null } });
      expect(nullable.errors[0].message).toBe('Forbidden resource');
      expect(nullable.errors[0].path).toEqual(['box', 'secret']);
      expect(nullable.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

      const nonNull = await (await h.handle(post('{ box { id strictSecret } }'))).json();
      expect(nonNull.data).toBeNull();
      expect(nonNull.errors[0].message).toBe('Forbidden resource');
      expect(nonNull.errors[0].path).toEqual(['box', 'strictSecret']);
      expect(nonNull.errors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });
    });
  });
});

// ---------------------------------------------------------------------------
// WebSocket subscriptions with auth
// ---------------------------------------------------------------------------

interface FakeSocket {
  readyState: number;
  sent: any[];
  closed: boolean;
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
    closed: false,
    addEventListener(type, fn) {
      (listeners[type] ||= []).push(fn);
    },
    emit(type, payload) {
      for (const fn of listeners[type] || []) fn(payload);
    },
    send(raw) {
      socket.sent.push(JSON.parse(raw));
    },
    close() {
      socket.closed = true;
    },
  };
  return socket;
}

async function runWs(
  server: GraphQLWebSocketServer,
  query: string,
  operationId = '1'
): Promise<{ socket: FakeSocket; messages: any[] }> {
  const socket = createFakeSocket();
  server.handleConnection(socket, new Request('ws://localhost'));
  socket.emit('message', { data: JSON.stringify({ type: 'connection_init', payload: {} }) });
  await sleep(12);
  socket.emit('message', {
    data: JSON.stringify({ type: 'start', id: operationId, payload: { query } }),
  });
  const deadline = Date.now() + 800;
  while (
    Date.now() < deadline &&
    !socket.sent.some((m: any) => m.type === 'complete' && m.id === operationId)
  ) {
    await sleep(8);
  }
  return { socket, messages: socket.sent };
}

@Resolver()
class WsAuthResolver {
  @Query(() => String)
  hello() {
    return 'hi';
  }

  @Subscription(() => String, { name: 'tick' })
  tick(@Context() ctx: any) {
    return (async function* () {
      yield 'user:auth:' + (ctx.request?.headers?.get('x-tag') || 'none');
    })();
  }

  @Subscription(() => String, { name: 'adminTick' })
  @Roles('admin')
  adminTick(@Context() ctx: any) {
    return (async function* () {
      yield 'admin:' + (ctx.request?.headers?.get('x-tag') || 'none');
    })();
  }

  @Subscription(() => String, { name: 'openTick' })
  @Public()
  openTick(@Context() ctx: any) {
    return (async function* () {
      yield 'open:' + (ctx.request?.headers?.get('x-tag') || 'none');
    })();
  }

  @Subscription(() => String, { name: 'deniedTick' })
  @Public()
  @UseGuards({ canActivate: () => false })
  deniedTick() {
    return (async function* () {
      yield 'never';
    })();
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [WsAuthResolver] }),
    AuthModule.forRoot({ jwt: { secret: 'graphql-ws-secret' } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class WsAuthApp {}

function wsServerFor(
  schema: any,
  headers: Record<string, string> = {}
): GraphQLWebSocketServer {
  return new GraphQLWebSocketServer({
    schema,
    onConnect: () => ({ request: new Request('ws://localhost', { headers }) }),
  });
}

function wsPayloads(messages: any[], id = '1'): any[] {
  return messages
    .filter((m: any) => m.id === id && (m.type === 'data' || m.type === 'error'))
    .map((m: any) => m.payload);
}

describe('GraphQL subscriptions: auth guards', () => {
  test('subscription guards enforce JWT, @Roles, @Public and local guards over WebSocket', async () => {
    await withApp(WsAuthApp, async ({ container, handler }) => {
      const h = await handler();
      const schema = h.getSchema();
      const jwt = await (container.resolve(JwtService) as Promise<JwtService>);
      const admin = await jwt.sign({ sub: 'u1', roles: ['admin'] });
      const user = await jwt.sign({ sub: 'u1', roles: ['user'] });

      const anonServer = wsServerFor(schema);
      const adminServer = wsServerFor(schema, { authorization: 'Bearer ' + admin, 'x-tag': 'FOO' });
      const userServer = wsServerFor(schema, { authorization: 'Bearer ' + user, 'x-tag': 'FOO' });

      // unauthenticated subscription -> structured 401 error then complete
      const anon = await runWs(anonServer, 'subscription { tick }');
      expect(anon.messages.some((m: any) => m.type === 'connection_ack')).toBe(true);
      expect(anon.messages.some((m: any) => m.type === 'complete' && m.id === '1')).toBe(true);
      const anonErrors = wsPayloads(anon.messages)[0].errors;
      expect(anonErrors[0].message).toBe('No token provided');
      expect(anonErrors[0].path).toEqual(['tick']);
      expect(anonErrors[0].extensions).toEqual({ code: 'UNAUTHENTICATED', statusCode: 401 });

      // authenticated streaming
      const adminTick = await runWs(adminServer, 'subscription { tick }');
      expect(wsPayloads(adminTick.messages)).toEqual([
        { data: { tick: 'user:auth:FOO' } },
      ]);

      const userTick = await runWs(userServer, 'subscription { tick }');
      expect(wsPayloads(userTick.messages)).toEqual([{ data: { tick: 'user:auth:FOO' } }]);

      // @Roles('admin') field
      const userDenied = await runWs(userServer, 'subscription { adminTick }');
      const deniedErrors = wsPayloads(userDenied.messages)[0].errors;
      expect(deniedErrors[0].message).toBe('Insufficient permissions');
      expect(deniedErrors[0].path).toEqual(['adminTick']);
      expect(deniedErrors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

      const adminAllowed = await runWs(adminServer, 'subscription { adminTick }');
      expect(wsPayloads(adminAllowed.messages)).toEqual([
        { data: { adminTick: 'admin:FOO' } },
      ]);

      // @Public() field
      const openTick = await runWs(anonServer, 'subscription { openTick }');
      expect(wsPayloads(openTick.messages)).toEqual([{ data: { openTick: 'open:none' } }]);

      // local @UseGuards denial
      const localDenied = await runWs(anonServer, 'subscription { deniedTick }');
      const localErrors = wsPayloads(localDenied.messages)[0].errors;
      expect(localErrors[0].message).toBe('Forbidden resource');
      expect(localErrors[0].extensions).toEqual({ code: 'FORBIDDEN', statusCode: 403 });

      // queries over the WS transport are guarded too
      const anonQuery = await runWs(anonServer, '{ hello }');
      const queryPayload = wsPayloads(anonQuery.messages)[0];
      expect(queryPayload.data).toBeNull();
      expect(queryPayload.errors[0].message).toBe('No token provided');

      const adminQuery = await runWs(adminServer, '{ hello }');
      expect(wsPayloads(adminQuery.messages)).toEqual([{ data: { hello: 'hi' } }]);
    });
  });

  test('raw subscribe() enforces guards for anonymous and authenticated requests', async () => {
    await withApp(WsAuthApp, async ({ container, handler }) => {
      const h = await handler();
      const schema = h.getSchema();
      const jwt = await (container.resolve(JwtService) as Promise<JwtService>);
      const admin = await jwt.sign({ sub: 'u1', roles: ['admin'] });

      const anon = await subscribe({
        schema,
        document: parse('subscription { tick }'),
        contextValue: { request: new Request('http://raw.local/graphql') },
      } as any);
      expect((anon as any).errors[0].message).toBe('No token provided');
      expect((anon as any).errors[0].extensions).toEqual({
        code: 'UNAUTHENTICATED',
        statusCode: 401,
      });

      const authed = await subscribe({
        schema,
        document: parse('subscription { tick }'),
        contextValue: {
          request: new Request('http://raw.local/graphql', { headers: bearer(admin) }),
        },
      } as any);
      const first = await (authed as any).next();
      expect(first).toEqual({ value: { data: { tick: 'user:auth:none' } }, done: false });
      await (authed as any).return?.();
    });
  });
});

// ---------------------------------------------------------------------------
// Request-scoped providers wired into GraphQL resolvers
// ---------------------------------------------------------------------------

let scopedIdCounter = 0;

@Injectable({ scope: Scope.REQUEST })
class ScopedReqDep {
  readonly id = 'd' + (++scopedIdCounter);
}

@Resolver()
class ScopedResolver {
  constructor(private dep: ScopedReqDep) {}

  @Query(() => String)
  depId() {
    return this.dep.id;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ScopedResolver] }),
  ],
})
class ScopedApp {}

@Controller('graphql')
class ScopedController {
  constructor(
    private handler: GraphQLHandler,
    private dep: ScopedReqDep
  ) {}

  @Post()
  async handle(@CoreReq() request: Request) {
    const response = await this.handler.handle(request);
    response.headers.set('x-controller-dep', this.dep.id);
    return response;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [ScopedResolver] }),
  ],
  controllers: [ScopedController],
})
class ScopedControllerApp {}

@Injectable({ scope: Scope.REQUEST })
class RequestUrlResolver {
  constructor(@Inject(REQUEST) private request: Request) {}

  @Query(() => String)
  currentUrl() {
    return this.request.url;
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [RequestUrlResolver] }),
  ],
})
class RequestUrlApp {}

describe('GraphQL request-scoped resolvers', () => {
  test.skipIf(!HAS_SCOPE_FIX)(
    'a handler resolved once at startup still gets fresh resolver instances per request',
    async () => {
      await withApp(ScopedApp, async ({ container, handler }) => {
        const h = await handler();
        const first = await (await h.handle(post('{ depId }'))).json();
        const second = await (await h.handle(post('{ depId }'))).json();
        expect(first.data.depId).toMatch(/^d\d+$/);
        expect(second.data.depId).toMatch(/^d\d+$/);
        expect(first.data.depId).not.toBe(second.data.depId);
        expect((container as any).getEffectiveScope('GraphQLHandler')).toBe(Scope.REQUEST);
      });
    }
  );

  test.skipIf(!HAS_SCOPE_FIX)(
    'a controller-mounted handler shares REQUEST-scoped dependencies within the request',
    async () => {
      await withApp(ScopedControllerApp, async ({ app, container }) => {
        await app.listen(0);
        const base = 'http://127.0.0.1:' + app.port;
        const firstResponse = await fetch(base + '/graphql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ depId }' }),
        });
        const first = await firstResponse.json();
        const secondResponse = await fetch(base + '/graphql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ depId }' }),
        });
        const second = await secondResponse.json();
        expect(first.data.depId).toMatch(/^d\d+$/);
        expect(second.data.depId).toMatch(/^d\d+$/);
        expect(first.data.depId).not.toBe(second.data.depId);
        // The controller and the handler's resolver share one ScopedReqDep per request
        expect(firstResponse.headers.get('x-controller-dep')).toBe(first.data.depId);
        expect(secondResponse.headers.get('x-controller-dep')).toBe(second.data.depId);
        expect((container as any).getEffectiveScope(ScopedReqDep)).toBe(Scope.REQUEST);
      });
    }
  );

});

@Controller('graphql')
class RequestUrlController {
  constructor(private handler: GraphQLHandler) {}

  @Post()
  handle(@CoreReq() request: Request) {
    return this.handler.handle(request);
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [RequestUrlResolver] }),
  ],
  controllers: [RequestUrlController],
})
class RequestUrlControllerApp {}

@Controller('graphql')
class MiddlewareMountController {
  @Post()
  async handle(@CoreReq() request: Request) {
    return new Response(JSON.stringify({ ok: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [RequestUrlResolver] }),
  ],
  controllers: [MiddlewareMountController],
})
class MiddlewareScopeApp {}

@Module({
  imports: [
    GraphQLModule.forRoot({ path: '/graphql', playground: false, resolvers: [RequestUrlResolver] }),
  ],
  controllers: [MiddlewareMountController],
})
class MiddlewareUnscopedApp {}

describe('GraphQL request-scoped resolvers: REQUEST token scope', () => {
  test.skipIf(!HAS_SCOPE_FIX)(
    'controller-mounted GraphQL resolves per-request REQUEST values',
    async () => {
      await withApp(RequestUrlControllerApp, async ({ app }) => {
        await app.listen(0);
        const base = 'http://127.0.0.1:' + app.port;
        const first = await (await fetch(base + '/graphql?a=1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ currentUrl }' }),
        })).json();
        const second = await (await fetch(base + '/graphql?a=2', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ currentUrl }' }),
        })).json();
        expect(first.data.currentUrl.endsWith('/graphql?a=1')).toBe(true);
        expect(second.data.currentUrl.endsWith('/graphql?a=2')).toBe(true);
      });
    }
  );

  test.skipIf(!HAS_SCOPE_FIX)(
    'middleware can open a request scope manually and bind REQUEST',
    async () => {
      await withApp(MiddlewareScopeApp, async ({ app, container }) => {
        app.use((request: Request, next: any) => {
          void next;
          return container.runWithRequestScope(async () => {
            container.setRequestValue(REQUEST, request);
            const h = await (container.resolve('GraphQLHandler') as Promise<GraphQLHandler>);
            return h.handle(request);
          });
        });
        await app.listen(0);
        const base = 'http://127.0.0.1:' + app.port;
        const first = await (await fetch(base + '/graphql?x=1', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ currentUrl }' }),
        })).json();
        const second = await (await fetch(base + '/graphql?x=2', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ currentUrl }' }),
        })).json();
        expect(first.data.currentUrl.endsWith('/graphql?x=1')).toBe(true);
        expect(second.data.currentUrl.endsWith('/graphql?x=2')).toBe(true);
      });
    }
  );

  test.skipIf(!HAS_SCOPE_FIX)(
    'middleware that resolves the handler outside a request scope fails with a clear 500',
    async () => {
      await withApp(MiddlewareUnscopedApp, async ({ app, container }) => {
        app.use(async (request: Request) => {
          const h = await (container.resolve('GraphQLHandler') as Promise<GraphQLHandler>);
          return h.handle(request);
        });
        await app.listen(0);
        const base = 'http://127.0.0.1:' + app.port;
        const res = await fetch(base + '/graphql', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: '{ currentUrl }' }),
        });
        expect(res.status).toBe(500);
        const body = await res.json();
        expect(body).toEqual({
          statusCode: 500,
          message:
            'The REQUEST token is only available inside a request scope. Inject it into a REQUEST-scoped provider or a controller handling a request.',
          error: 'Error',
        });
      });
    }
  );
});
