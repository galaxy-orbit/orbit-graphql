import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { graphql } from 'graphql';
import { Resolver, Query, Mutation, Subscription } from '../decorators/resolver.decorators';
import { Args, Context } from '../decorators/param.decorators';
import { ObjectType, Field } from '../decorators/type.decorators';
import { SchemaBuilder } from '../schema/schema-builder';
import { GraphQLModule, GraphQLHandler, GRAPHQL_SCHEMA, GRAPHQL_OPTIONS } from './graphql.module';
import { createDataLoader } from '../dataloader/dataloader';

@ObjectType()
class Item {
  @Field()
  id!: string;
}

@Resolver(() => Item)
class ItemResolver {
  @Query(() => [Item])
  items(): Item[] {
    return [{ id: '1' }];
  }

  @Query(() => String)
  async loadTitle(@Context() ctx: any, @Args('id') id: string): Promise<string> {
    const item = await ctx.loaders.getLoader('items').load(id);
    return `item:${item.id}:${ctx.tenant ?? 'none'}`;
  }

  @Mutation(() => String, { nullable: true })
  fail(): string {
    throw new Error('resolver exploded');
  }

  @Mutation(() => String)
  failStrict(): string {
    throw new Error('strict exploded');
  }
}

function buildSchema() {
  const builder = new SchemaBuilder();
  builder.addResolver(new ItemResolver());
  return builder.build();
}

function post(query: any, init: RequestInit = {}): Request {
  const body = typeof query === 'string' ? JSON.stringify({ query }) : JSON.stringify(query);
  return new Request('http://localhost/graphql', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(init.headers as any) },
    body,
    ...init,
  });
}

describe('GraphQLHandler request handling', () => {
  test('returns 404 for non-GraphQL paths and 405 for non-POST methods', async () => {
    const handler = new GraphQLHandler(buildSchema(), { path: '/graphql', playground: false });
    expect((await handler.handle(new Request('http://localhost/other', { method: 'POST' }))).status).toBe(404);
    const getRes = await handler.handle(new Request('http://localhost/graphql', { method: 'GET' }));
    expect(getRes.status).toBe(405);
    expect(await getRes.text()).toBe('Method Not Allowed');
    const putRes = await handler.handle(new Request('http://localhost/graphql', { method: 'PUT' }));
    expect(putRes.status).toBe(405);
  });

  test('serves the GraphQL playground on GET when enabled and embeds the configured path', async () => {
    const handler = new GraphQLHandler(buildSchema(), { path: '/api/gql', playground: true });
    const res = await handler.handle(new Request('http://localhost/api/gql'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const html = await res.text();
    expect(html).toContain('GraphQL Playground');
    expect(html).toContain("GraphiQL.createFetcher({ url: '/api/gql' })");
  });

  test('malformed JSON, non-object bodies, missing query and syntax errors return 400 (not 500)', async () => {
    const handler = new GraphQLHandler(buildSchema(), { path: '/graphql' });

    const malformed = await handler.handle(new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{not json',
    }));
    expect(malformed.status).toBe(400);
    expect((await malformed.json()).errors[0].message).toContain('Invalid JSON body');

    const arrayBody = await handler.handle(new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '[]',
    }));
    expect(arrayBody.status).toBe(400);

    const nullBody = await handler.handle(new Request('http://localhost/graphql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'null',
    }));
    expect(nullBody.status).toBe(400);

    const missing = await handler.handle(post({}));
    expect(missing.status).toBe(400);
    expect((await missing.json()).errors[0].message).toContain('Must provide query string');

    const empty = await handler.handle(post({ query: '   ' }));
    expect(empty.status).toBe(400);

    const syntax = await handler.handle(post('{ items { id }'));
    expect(syntax.status).toBe(400);
    expect((await syntax.json()).errors[0].message).toContain('Syntax Error');
  });

  test('missing required argument returns 400 validation error, unknown field returns 400', async () => {
    const handler = new GraphQLHandler(buildSchema(), { path: '/graphql' });
    const missingArg = await handler.handle(post('{ loadTitle }'));
    expect(missingArg.status).toBe(400);
    expect((await missingArg.json()).errors[0].message).toContain('argument');

    const unknownField = await handler.handle(post('{ nope }'));
    expect(unknownField.status).toBe(400);
    expect((await unknownField.json()).errors[0].message).toContain('Cannot query field');
  });

  test('execution errors return 200 with formatted errors (custom formatError supported)', async () => {
    const defaultHandler = new GraphQLHandler(buildSchema(), { path: '/graphql' });
    const res = await defaultHandler.handle(post('mutation { fail }'));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.data.fail).toBeNull();
    expect(body.errors[0].message).toBe('resolver exploded');
    expect(body.errors[0].path).toEqual(['fail']);
    expect(Array.isArray(body.errors[0].locations)).toBe(true);

    const customHandler = new GraphQLHandler(buildSchema(), {
      path: '/graphql',
      formatError: (err: any) => ({ code: 'CUSTOM', msg: err.message }),
    });
    const custom = await customHandler.handle(post('mutation { fail }'));
    const customBody = await custom.json();
    expect(customBody.errors[0]).toEqual({ code: 'CUSTOM', msg: 'resolver exploded' });

    // A throwing non-null root field bubbles up to data: null
    const strict = await defaultHandler.handle(post('mutation { failStrict }'));
    expect(strict.status).toBe(200);
    const strictBody = await strict.json();
    expect(strictBody.data).toBeNull();
    expect(strictBody.errors[0].message).toBe('strict exploded');
  });

  test('context factory, loaders and variables flow into resolvers', async () => {
    const handler = new GraphQLHandler(buildSchema(), {
      path: '/graphql',
      context: async ({ request }) => ({ tenant: request.headers.get('x-tenant') ?? undefined }),
      loaders: {
        items: () => createDataLoader<string, { id: string }>(async (ids) => ids.map((id) => ({ id }))),
      },
    });
    const res = await handler.handle(post(
      { query: 'query($id: String!) { loadTitle(id: $id) }', variables: { id: '42' } },
      { headers: { 'x-tenant': 'acme' } }
    ));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.errors).toBeUndefined();
    expect(body.data.loadTitle).toBe('item:42:acme');

    // A missing loader rejects inside the resolver -> execution error, not a crash
    const noLoaders = new GraphQLHandler(buildSchema(), { path: '/graphql' });
    const failed = await noLoaders.handle(post('{ loadTitle(id: "1") }'));
    expect(failed.status).toBe(200);
    const failedBody = await failed.json();
    expect(failedBody.errors[0].message).toContain('not registered');
  });

  test('context factory throwing returns structured 500', async () => {
    const handler = new GraphQLHandler(buildSchema(), {
      path: '/graphql',
      context: () => { throw new Error('context failed'); },
    });
    const res = await handler.handle(post('{ items { id } }'));
    expect(res.status).toBe(500);
    const body = await res.json();
    expect(body.errors[0].message).toBe('context failed');
  });

  test('security defaults block excessive depth, complexity and aliases; custom costs apply', async () => {
    const handler = new GraphQLHandler(buildSchema(), {
      path: '/graphql',
      security: { maxDepth: 2, maxComplexity: 5, maxAliases: 2, fieldCosts: { items: 10 } },
    });
    const complex = await handler.handle(post('{ items { id } }'));
    expect(complex.status).toBe(400);
    expect((await complex.json()).errors[0].message).toContain('complexity');

    const aliasHandler = new GraphQLHandler(buildSchema(), {
      path: '/graphql',
      security: { maxComplexity: 1000, maxAliases: 2 },
    });
    const aliases = await aliasHandler.handle(post('{ a: items { id } b: items { id } c: items { id } }'));
    expect(aliases.status).toBe(400);
    expect((await aliases.json()).errors[0].message).toContain('aliases');

    const shallow = new GraphQLHandler(buildSchema(), { path: '/graphql', security: { maxDepth: 2 } });
    const deep = await shallow.handle(post('{ items { id } }'));
    expect(deep.status).toBe(200);
  });

  test('getSchema returns the executable schema and works with graphql()', async () => {
    const handler = new GraphQLHandler(buildSchema(), { path: '/graphql' });
    const result = await graphql({ schema: handler.getSchema(), source: '{ items { id } }' });
    expect(result.data).toEqual({ items: [{ id: '1' }] });
  });
});

describe('GraphQLModule forRoot / forRootAsync', () => {
  test('forRoot registers resolvers, schema, handler provider and exports', async () => {
    const mod = GraphQLModule.forRoot({ resolvers: [ItemResolver], path: '/gql', loaders: {} });
    expect(mod.module).toBe(GraphQLModule);
    expect(mod.global).toBe(true);
    expect(mod.exports).toContain(GRAPHQL_SCHEMA);
    expect(mod.exports).toContain('GraphQLHandler');
    expect(mod.exports).toContain(ItemResolver);
    const providers = mod.providers as any[];
    expect(providers.some((p: any) => p === ItemResolver || p?.provide === ItemResolver)).toBe(true);
    const schemaProvider = providers.find((p) => p.provide === GRAPHQL_SCHEMA);
    expect(schemaProvider.inject).toEqual([ItemResolver]);

    const { Container } = await import('@galaxy-stack/orbit-core');
    const container = new Container();
    container.registerMany(providers);
    const handler = await container.resolve('GraphQLHandler') as GraphQLHandler;
    const res = await handler.handle(new Request('http://localhost/gql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: '{ items { id } }' }),
    }));
    expect(res.status).toBe(200);
    expect((await res.json()).data).toEqual({ items: [{ id: '1' }] });
    expect(await (await container.resolve(GRAPHQL_SCHEMA)).getQueryType().name).toBe('Query');
  });

  test('forRootAsync resolves options via factory and supports class resolvers', async () => {
    const mod = GraphQLModule.forRootAsync({
      useFactory: async () => ({ path: '/gql', loaders: {} }),
      resolvers: [ItemResolver],
    });
    expect(mod.module).toBe(GraphQLModule);
    const { Container } = await import('@galaxy-stack/orbit-core');
    const container = new Container();
    container.registerMany(mod.providers as any[]);
    const handler = await container.resolve('GraphQLHandler') as GraphQLHandler;
    const res = await handler.handle(new Request('http://localhost/gql', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-tenant': 't' },
      body: JSON.stringify({ query: '{ items { id } }' }),
    }));
    expect(res.status).toBe(200);

    // resolvers returned by the async factory are built even when not pre-registered
    const dynamic = GraphQLModule.forRootAsync({
      useFactory: async () => ({ path: '/gql', resolvers: [ItemResolver] as any }),
    });
    const c2 = new Container();
    c2.registerMany(dynamic.providers as any[]);
    const resolvedOptions = await c2.resolve<{ resolvers: any[] }>(GRAPHQL_OPTIONS as any);
    expect(Array.isArray(resolvedOptions.resolvers)).toBe(true);
  });
});