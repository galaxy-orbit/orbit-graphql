# @galaxy-stack/orbit-graphql

[![npm version](https://img.shields.io/npm/v/@galaxy-stack/orbit-graphql.svg)](https://www.npmjs.com/package/@galaxy-stack/orbit-graphql)
[![docs](https://img.shields.io/badge/docs-galaxy--orbit--framework.vercel.app-blue)](https://galaxy-orbit-framework.vercel.app)

Part of the [Orbit framework](https://github.com/galaxy-orbit/packages) — a NestJS-style backend framework for [Bun](https://bun.sh).

## Installation

```bash
bun add @galaxy-stack/orbit-graphql
```
## Mô tả
Module GraphQL cho Orbit với code-first approach, DataLoader support và WebSocket subscriptions.

## Tính năng chính

### 1. Code-First Decorators
```typescript
import { 
  ObjectType, Field, Query, Mutation, 
  Resolver, Args, Int 
} from '@galaxy-stack/orbit-graphql';

@ObjectType()
class User {
  @Field(() => Int)
  id!: number;

  @Field()
  name!: string;

  @Field({ nullable: true })
  email?: string;
}

@Resolver(() => User)
class UserResolver {
  @Query(() => User)
  async user(@Args('id', Int) id: number) {
    return await this.userService.findById(id);
  }

  @Query(() => [User])
  async users() {
    return await this.userService.findAll();
  }

  @Mutation(() => User)
  async createUser(@Args('input') input: CreateUserInput) {
    return await this.userService.create(input);
  }
}
```

### 2. Input Types
```typescript
@InputType()
class CreateUserInput {
  @Field()
  name!: string;

  @Field({ nullable: true })
  email?: string;
}
```

### 3. DataLoader (N+1 Prevention)
```typescript
import { createDataLoader, ResolveField, Parent } from '@galaxy-stack/orbit-graphql';

@Resolver(() => Post)
class PostResolver {
  private authorLoader = createDataLoader(
    async (ids: number[]) => this.userService.findByIds(ids)
  );

  @ResolveField(() => User)
  async author(@Parent() post: Post) {
    return this.authorLoader.load(post.authorId);
  }
}
```

### 4. Subscriptions
```typescript
import { Subscription, PubSub } from '@galaxy-stack/orbit-graphql';

@Resolver()
class NotificationResolver {
  @Subscription(() => Notification)
  notificationAdded() {
    return pubSub.asyncIterator('NOTIFICATION_ADDED');
  }
}

// Publish event
pubSub.publish('NOTIFICATION_ADDED', { notificationAdded: notification });
```

## Cấu hình Module

```typescript
import { GraphQLModule } from '@galaxy-stack/orbit-graphql';

@Module({
  imports: [
    GraphQLModule.forRoot({
      autoSchemaFile: true,
      playground: true,
      subscriptions: {
        'graphql-ws': true,
      },
    }),
  ],
  providers: [UserResolver, PostResolver],
})
class AppModule {}
```

## Field Decorators

```typescript
@ObjectType()
class Product {
  @Field(() => Int)
  id!: number;

  @Field(() => Float)
  price!: number;

  @Field(() => [String])
  tags!: string[];

  @Field(() => Int, { defaultValue: 0 })
  stock!: number;

  @Field({ deprecationReason: 'Use newField instead' })
  oldField!: string;
}
```

## Enums

```typescript
import { registerEnumType } from '@galaxy-stack/orbit-graphql';

enum UserRole {
  ADMIN = 'ADMIN',
  USER = 'USER',
}

registerEnumType(UserRole, { name: 'UserRole' });

@ObjectType()
class User {
  @Field(() => UserRole)
  role!: UserRole;
}
```

## Guards & Interceptors

Guards and interceptors are executed for **every resolver field** (queries, mutations,
`@ResolveField` resolvers and subscriptions), using the same decorators and
`APP_GUARD` / `APP_INTERCEPTOR` providers as HTTP routes. No separate GraphQL-only
guard contract is required: `@galaxy-stack/orbit-auth` and `@galaxy-stack/orbit-throttler`
work on GraphQL resolvers unchanged.

### Execution order

Guards run first (in this order), then interceptors wrap the resolver call in the
same order (outermost first):

1. `APP_GUARD` / `APP_INTERCEPTOR` providers collected from the module tree (in
   registration order — multiple `APP_GUARD` providers are supported)
2. `app.useGlobalGuards()` / `app.useGlobalInterceptors()` (imperative globals)
3. `GraphQLModule.forRoot({ guards, interceptors })` module-level options
4. resolver class decorators (`@UseGuards` / `@UseInterceptors` on the class)
5. resolver method decorators

Every guard receives a GraphQL-flavored `ExecutionContext`:

| Method | GraphQL value |
| --- | --- |
| `getType()` | `'graphql'` |
| `getClass()` | resolver class (constructor) |
| `getHandler()` | resolver method (decorator metadata target) |
| `getRequest()` | the HTTP `Request` for the current GraphQL call |
| `getResponse()` | per-request `OrbitResponse` — `header()` writes are merged into the response |
| `switchToHttp()` | `getRequest()`, `getResponse()`, `getNext()` |
| `switchToRpc()` | `getData()` (root/args), `getContext()` (GraphQL context) |
| `switchToWs()` | `getData()`, `getPattern()` (field name) |

Returning `false` from a guard rejects the field with `Forbidden resource`
(`extensions.code = 'FORBIDDEN'`, `statusCode: 403`). Throwing an
`HttpException` (or any error with `getStatus()` / `statusCode` / `status`)
produces GraphQL `extensions`: `{ code, statusCode, ... }` — e.g. 401 →
`UNAUTHENTICATED`, 403 → `FORBIDDEN`, 429 → `TOO_MANY_REQUESTS`, 418 →
`HTTP_418`. `UnauthorizedException`, `NotFoundException`, `ThrottlerException`, etc.
all map automatically.

Resolver-thrown errors keep their own shape: a plain `Error` has no `extensions`,
and an error that already carries `extensions` (e.g. a `GraphQLError` with
`extensions.code`) is passed through verbatim.

### Auth example

```typescript
import { APP_GUARD } from '@galaxy-stack/orbit-core';
import { AuthModule, JwtAuthGuard, Public, Roles, CurrentUser } from '@galaxy-stack/orbit-auth';
import { GraphQLModule, Resolver, Query, ResolveField } from '@galaxy-stack/orbit-graphql';

@Resolver(() => User)
class UserResolver {
  @Query(() => User)
  @Roles('admin')
  async user(@Args('id') id: string, @CurrentUser('sub') userId: string) {
    return this.users.findById(id);
  }

  @Query(() => String)
  @Public()
  health() {
    return 'ok';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ resolvers: [UserResolver] }),
    AuthModule.forRoot({ jwt: { secret: process.env.JWT_SECRET! } }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: JwtAuthGuard }],
})
class AppModule {}
```

`@Public()` on the method or class bypasses authentication (it wins over
`@Roles()`). `@Roles('user', 'admin')` is any-of. `@CurrentUser()` and
`@CurrentUser('sub')` inject the verified payload (they are regular Orbit
parameter decorators resolved after guards run).

### Rate limiting example

```typescript
import { APP_GUARD } from '@galaxy-stack/orbit-core';
import { ThrottlerModule, ThrottlerGuard, Throttle, SkipThrottle } from '@galaxy-stack/orbit-throttler';

@Resolver()
class ProductResolver {
  @Query(() => [Product])
  @Throttle(20, 60) // 20 requests per 60s for this field
  products() {
    return this.products.findAll();
  }

  @Query(() => String)
  @SkipThrottle()
  ping() {
    return 'pong';
  }
}

@Module({
  imports: [
    GraphQLModule.forRoot({ resolvers: [ProductResolver] }),
    ThrottlerModule.forRoot({ limit: 100, ttl: 60 }),
  ],
  providers: [{ provide: APP_GUARD, useExisting: ThrottlerGuard }],
})
class AppModule {}
```

Rate-limit headers (`X-RateLimit-Limit`, `X-RateLimit-Remaining`, `X-RateLimit-Reset`,
`Retry-After`) are written on the GraphQL HTTP response. On rejection the error
carries `extensions: { code: 'TOO_MANY_REQUESTS', statusCode: 429, retryAfter, throttler }`.
Every field is throttled independently (keys include the resolver class name and
field name). Named/multiple throttler tiers (`throttlers: [...]`, `@Throttle({ short: { ... } })`,
`@SkipThrottle({ short: true })`, function-valued limits and `keyGenerator`) work on
GraphQL fields just like on HTTP routes.

Because HTTP has a single status code, GraphQL failures still return HTTP 200 with
the error in the `errors` array. For nullable fields the rest of the data is
returned (with the field set to `null`); for non-null fields the error bubbles to
the nearest nullable parent, exactly as in GraphQL execution.

### Subscriptions and raw execution

Guards also run for WebSocket subscriptions and for schemas executed directly with
`graphql()` / `subscribe()`:

* `GraphQLWebSocketServer` applies guards/interceptors when the subscription is
  started. Use `onConnect` to build the per-connection context with a `request`
  (e.g. carrying the Authorization header):
  ```typescript
  const ws = new GraphQLWebSocketServer({
    schema: handler.getSchema(),
    onConnect: (params) => ({
      request: new Request('ws://localhost', { headers: { authorization: params.authorization } }),
    }),
  });
  ```
* Raw `graphql({ schema, source, contextValue: { request } })` runs the schema-level
  enhancer runtime: `APP_GUARD` providers, `guards` module options and local
  `@UseGuards()` are applied when `contextValue.request` is supplied (or the
  request is `undefined`, in which case auth guards reject).

### Request-scoped resolvers

Resolvers can inject `REQUEST` or depend on `Scope.REQUEST` providers. When the
resolver graph is request-scoped, `GraphQLHandler` resolves a fresh handler per
request automatically (both when called directly and when mounted on a controller).
Mount the handler on a controller route for HTTP access:

```typescript
@Controller('graphql')
class GraphQLController {
  constructor(private readonly handler: GraphQLHandler) {}

  @Post()
  handle(@Req() request: Request) {
    return this.handler.handle(request);
  }
}
```

When invoked from custom middleware, wrap the call in
`container.runWithRequestScope(() => { container.setRequestValue(REQUEST, request); ... })`
so the `REQUEST` token is available.

### Parameter decorators

Orbit/common parameter decorators work on resolver methods alongside the GraphQL
`@Args` / `@Context` / `@Parent` decorators:

| Decorator | GraphQL behavior |
| --- | --- |
| `@Req()` | the HTTP `Request` |
| `@Res()` | per-request `OrbitResponse` (`header()` / `status()` buffered onto the response) |
| `@Headers()` / `@Headers('X-Foo')` | lowercase header map / single header (case-insensitive) |
| `@Ip()` | first `X-Forwarded-For` entry, otherwise `'unknown'` |
| `@HostParam()` / `@HostParam('host')` | URL hostname |
| `@HostParam('hostname')` | `Host` header when present, otherwise URL hostname |
| `@HostParam('sub')` | first label of the URL hostname |
| `@Session()` | per-request session object (fresh for each request) |
| `createParamDecorator(fn)` | `fn(data, executionContext)` with the GraphQL execution context |

`@Body()`, `@Query()`, `@Param()` and file decorators have no GraphQL equivalent;
use `@Args()` for input.

### Limitations

* GraphQL errors are reported in the `errors` array with HTTP 200; guard/interceptor
  rejections cannot change the HTTP status code (unlike REST routes).
* `@Res()` writes headers only — `res.status()` / `res.json()` do not replace the
  GraphQL response envelope.
* Interceptors receive only the resolver call as `next.handle()`; there is no
  HTTP-only route context for pipes or exception filters.
* Request-scoped resolvers require `@galaxy-stack/orbit-core >= 0.3.1`; on older
  cores the handler falls back to a startup-resolved resolver instance.
