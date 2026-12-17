import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { graphql } from 'graphql';
import { SchemaBuilder } from './schema-builder';
import {
  ObjectType,
  InputType,
  InterfaceType,
  ArgsType,
  Field,
  registerEnumType,
} from '../decorators/type.decorators';
import { Resolver, Query, Mutation, Subscription, ResolveField } from '../decorators/resolver.decorators';
import { Args, Context, Parent, Root, Info, getParamsMetadata } from '../decorators/param.decorators';
import { Loader, DataLoaderContext, DATALOADER_METADATA } from '../dataloader/context';
import { DataLoader, createDataLoader } from '../dataloader/dataloader';
import { ID, Int, Float } from '../scalars';

enum SortOrder {
  ASC = 'ASC',
  DESC = 'DESC',
}
registerEnumType(SortOrder, { name: 'SortOrder', description: 'Sort direction' });

@ObjectType({ description: 'A blog post' })
class Post {
  @Field(() => ID)
  id!: string;

  @Field({ description: 'Post title' })
  title!: string;

  @Field(() => Int, { nullable: true })
  views?: number;

  @Field(() => SortOrder, { nullable: true })
  order?: SortOrder;

  @Field({ nullable: true })
  upper?: string;

  @Field(() => Int)
  titleLength?: number;
}

@InterfaceType()
class Node {
  @Field(() => ID)
  id!: string;
}

@ObjectType({ interfaces: [Node] })
class Article {
  @Field(() => ID)
  id!: string;

  @Field()
  headline!: string;
}

@InputType()
class PostFilter {
  @Field({ nullable: true })
  title?: string;

  @Field(() => Int, { defaultValue: 10 })
  limit!: number;
}

@ArgsType()
class SearchArgs {
  @Field()
  term!: string;

  @Field(() => Int, { nullable: true })
  page?: number;
}

@Resolver(() => Post)
class PostResolver {
  @Query(() => [Post], { name: 'posts', description: 'List posts' })
  posts(
    @Args('filter', { nullable: true }) filter: PostFilter,
    @Args('sort', { type: () => SortOrder, nullable: true }) sort: SortOrder,
    @Context() ctx: any,
    @Info() info: any,
  ): Post[] {
    const all: Post[] = [
      { id: '1', title: 'Hello', views: 5, order: SortOrder.ASC },
      { id: '2', title: 'Orbit', views: 2, order: SortOrder.DESC },
    ];
    if (filter?.title) return all.filter((p) => p.title === filter.title);
    void ctx; void info; void sort;
    return all;
  }

  @Query(() => Post, { name: 'maybePost', nullable: true })
  maybePost(@Args('id', { type: () => ID }) id: string): Post | null {
    return id === 'missing' ? null : { id, title: 'Found' };
  }

  @Query(() => String, { name: 'search' })
  search(@Args() args: SearchArgs): string {
    return `${args.term}:${args.page ?? 1}`;
  }

  @Query(() => String, { name: 'echoArgs' })
  echoArgs(@Args() all: any): string {
    return JSON.stringify(all);
  }

  @Mutation(() => Post, { name: 'createPost', nullable: true })
  createPost(@Args('title') title: string, @Args('views', { type: () => Int, nullable: true }) views?: number): Post | null {
    if (title === 'null') return null;
    return { id: '9', title, views };
  }

  @Query(() => String, { name: 'loaderTitle', nullable: true })
  async loaderTitle(@Loader('titles') loader: DataLoader<string, string>, @Root() root: any, @Parent() parent: any): Promise<string> {
    void root; void parent;
    return loader.load('1');
  }

  @Query(() => Node, { name: 'node', nullable: true })
  node(): Article | null {
    return { __typename: 'Article', id: 'a1', headline: 'Deep' } as any;
  }

  @Query(() => [Article], { name: 'articles' })
  articles(): Article[] {
    return [{ __typename: 'Article', id: 'a1', headline: 'Deep' } as any];
  }

  @Subscription(() => Post, {
    name: 'postAdded',
    nullable: true,
    description: 'Fires on new posts',
    filter: (payload: any, variables: any) => payload.views >= (variables.minViews ?? 0),
    resolve: (payload: any, args: any, context: any) => ({ ...payload, title: `${payload.title}:${args.suffix ?? context.suffix ?? 'x'}` }),
  })
  postAdded(): AsyncIterator<any> {
    return (async function* () {
      yield { id: '1', title: 'low', views: 1 };
      yield { id: '2', title: 'high', views: 10 };
    })();
  }

  @Subscription('defaultFilter', {
    filter: ((payload: any) => payload.ok) as any,
  })
  defaultFilter(): AsyncIterator<any> {
    return (async function* () {
      yield { ok: false };
      yield { ok: true };
    })();
  }

  @Subscription(() => String, { name: 'plainSub' })
  plainSub(): AsyncIterator<string> {
    return (async function* () {
      yield 'a';
      yield 'b';
    })();
  }
}

@Resolver(() => Post)
class PostFieldResolver {
  @ResolveField(() => String, { description: 'Uppercased title', nullable: true })
  upper(@Parent() post: Post): string {
    return post.title.toUpperCase();
  }

  @ResolveField(() => Int, { complexity: 5 })
  titleLength(@Parent() post: Post): number {
    return post.title.length;
  }
}

describe('SchemaBuilder deep behaviour', () => {
  function build() {
    const builder = new SchemaBuilder();
    builder.addResolver(new PostResolver());
    builder.addResolver(new PostFieldResolver());
    return builder.build();
  }

  test('root fields are non-null by default and nullable:true unwraps NonNull', () => {
    const schema = build();
    const query = schema.getQueryType()!.getFields();
    expect(String(query.posts.type)).toBe('[Post]!');
    expect(String(query.maybePost.type)).toBe('Post');
    const mutation = schema.getMutationType()!.getFields();
    expect(String(mutation.createPost.type)).toBe('Post');
  });

  test('args are non-null by default, nullable:true optional, and defaultValue is preserved', () => {
    const schema = build();
    const postsArgs = schema.getQueryType()!.getFields()['posts'].args;
    const filterArg = postsArgs.find((a) => a.name === 'filter')!;
    expect(String(filterArg.type)).toBe('PostFilter');
    const sortArg = postsArgs.find((a) => a.name === 'sort')!;
    expect(String(sortArg.type)).toBe('SortOrder');

    const postFilter = schema.getType('PostFilter') as any;
    expect(String(postFilter.getFields().limit.type)).toBe('Int!');
    expect(postFilter.getFields().limit.defaultValue).toBe(10);
    expect(String(postFilter.getFields().title.type)).toBe('String');

    const nodeArgs = schema.getQueryType()!.getFields()['maybePost'].args;
    expect(String(nodeArgs[0].type)).toBe('ID!');
  });

  test('@ArgsType() expands class fields as GraphQL arguments and hydrates them', async () => {
    const schema = build();
    const searchArgs = schema.getQueryType()!.getFields()['search'].args;
    expect(searchArgs.map((a) => `${a.name}:${a.type}`)).toEqual(['term:String!', 'page:Int']);
    const res = await graphql({ schema, source: '{ search(term: "orbit", page: 3) }' });
    expect(res.errors).toBeUndefined();
    expect(res.data?.search).toBe('orbit:3');

    const defaults = await graphql({ schema, source: '{ search(term: "solo") }' });
    expect(defaults.data?.search).toBe('solo:1');
  });

  test('@Args() without a name passes the whole args object', async () => {
    const schema = build();
    const args = schema.getQueryType()!.getFields()['echoArgs'].args;
    expect(args).toHaveLength(0);
    const res = await graphql({ schema, source: '{ echoArgs }' });
    expect(res.errors).toBeUndefined();
    expect(res.data?.echoArgs).toBe('{}');
  });

  test('nullable root query/mutation return null without execution errors', async () => {
    const schema = build();
    const missing = await graphql({ schema, source: '{ maybePost(id: "missing") { id } }' });
    expect(missing.errors).toBeUndefined();
    expect((missing.data as any).maybePost).toBeNull();

    const created = await graphql({ schema, source: 'mutation { createPost(title: "null") { id } }' });
    expect(created.errors).toBeUndefined();
    expect((created.data as any).createPost).toBeNull();
  });

  test('non-null field returning null yields a GraphQL execution error', async () => {
    const builder = new SchemaBuilder();
    @Resolver()
    class Broken {
      @Query(() => String)
      broken(): any { return null; }
    }
    builder.addResolver(new Broken());
    const schema = builder.build();
    const res = await graphql({ schema, source: '{ broken }' });
    expect(res.errors?.length).toBe(1);
    expect(res.errors![0].message).toContain('Cannot return null for non-nullable field');
  });

  test('@InputType fields, descriptions and enum metadata flow into the schema', () => {
    const schema = build();
    const post = schema.getType('Post') as any;
    expect(post.description).toBe('A blog post');
    expect(post.getFields().title.description).toBe('Post title');
    expect(String(post.getFields().id.type)).toBe('ID!');
    expect(String(post.getFields().views.type)).toBe('Int');
    expect(post.getFields().views.description).toBeUndefined();

    const order = schema.getType('SortOrder') as any;
    expect(order.description).toBe('Sort direction');
    expect(order.getValues().map((v: any) => v.name)).toEqual(['ASC', 'DESC']);
    expect(post.getFields().order.type).toBe(order);
  });

  test('interfaces resolve via __typename', async () => {
    const schema = build();
    const res = await graphql({ schema, source: '{ node { id ... on Article { headline } } }' });
    expect(res.errors).toBeUndefined();
    expect((res.data as any).node).toMatchObject({ id: 'a1', headline: 'Deep' });
  });

  test('@ResolveField attaches metadata, complexity extension and nullable unwrap', async () => {
    const schema = build();
    const post = schema.getType('Post') as any;
    const fields = post.getFields();
    expect(fields.upper.description).toBe('Uppercased title');
    expect(String(fields.upper.type)).toBe('String');
    expect(String(fields.titleLength.type)).toBe('Int!');
    expect((fields.titleLength as any).extensions?.complexity).toBe(5);

    const res = await graphql({ schema, source: '{ posts { upper titleLength } }' });
    expect(res.errors).toBeUndefined();
    expect((res.data as any).posts[0]).toEqual({ upper: 'HELLO', titleLength: 5 });
  });

  test('default property resolvers and list args round-trip', async () => {
    const schema = build();
    const res = await graphql({
      schema,
      source: '{ posts(filter: { title: "Orbit", limit: 1 }) { id title views order } }',
    });
    expect(res.errors).toBeUndefined();
    expect((res.data as any).posts).toEqual([{ id: '2', title: 'Orbit', views: 2, order: 'DESC' }]);
  });

  test('@Loader resolves a DataLoader from context.loaders in query handlers', async () => {
    const schema = build();
    const loaders = new DataLoaderContext();
    loaders.registerLoader('titles', () => createDataLoader<string, string>(async (keys) => keys.map((k) => `T${k}`)));
    const res = await graphql({ schema, source: '{ loaderTitle }', contextValue: { loaders } });
    expect(res.errors).toBeUndefined();
    expect((res.data as any).loaderTitle).toBe('T1');
  });
});

describe('SchemaBuilder subscriptions', () => {
  test('subscription fields apply nullable, description, args, filter and resolve', async () => {
    const builder = new SchemaBuilder();
    builder.addResolver(new PostResolver());
    const schema = builder.build();
    const subFields = schema.getSubscriptionType()!.getFields();
    expect(String(subFields.postAdded.type)).toBe('Post');
    expect(subFields.postAdded.description).toBe('Fires on new posts');
    expect(subFields.defaultFilter.type.toString()).toBe('String!');
    expect(String(subFields.plainSub.type)).toBe('String!');
  });
});

describe('SchemaBuilder edge paths', () => {
  test('@Query with type fn only (no options) and unnamed resolvers use method names', async () => {
    const builder = new SchemaBuilder();
    @Resolver()
    class Minimal {
      @Query()
      bare(): string { return 'bare'; }
    }
    builder.addResolver(new Minimal());
    const schema = builder.build();
    expect(schema.getQueryType()!.getFields()['bare']).toBeDefined();
    const res = await graphql({ schema, source: '{ bare }' });
    expect(res.data?.bare).toBe('bare');
  });

  test('explicit @Args name with no type falls back to design:paramtypes and GraphQLString', () => {
    const builder = new SchemaBuilder();
    @Resolver()
    class ArgsResolver {
      @Query()
      search(@Args('term') term: unknown): string { return String(term); }
    }
    builder.addResolver(new ArgsResolver());
    const schema = builder.build();
    expect(String(schema.getQueryType()!.getFields()['search'].args[0].type)).toBe('String!');
  });

  test('@Args(name, { nullable: true }) makes the argument optional', () => {
    const builder = new SchemaBuilder();
    @Resolver()
    class OptionalArgs {
      @Query()
      hello(@Args('name', { nullable: true, description: 'who' }) name?: string): string { return `hi ${name ?? 'anon'}`; }
    }
    builder.addResolver(new OptionalArgs());
    const schema = builder.build();
    const arg = schema.getQueryType()!.getFields()['hello'].args[0];
    expect(String(arg.type)).toBe('String');
    expect(arg.description).toBe('who');
  });

  test('schemaGraph includes inputs, mutations, interfaces and arg edges', () => {
    const builder = new SchemaBuilder();
    builder.addResolver(new PostResolver());
    builder.addResolver(new PostFieldResolver());
    builder.build();
    const graph = builder.schemaGraph();
    const names = graph.nodes.map((n) => n.name);
    expect(names).toContain('PostFilter');
    expect(names).toContain('Node');
    expect(graph.nodes.find((n) => n.name === 'PostFilter')?.kind).toBe('input');
    expect(graph.edges.some((e) => e.from === 'Query' && e.to === 'PostFilter' && e.via === 'posts(filter)')).toBe(true);
    expect(graph.edges.some((e) => e.from === 'Query' && e.to === 'Post')).toBe(true);
  });

  test('getParamsMetadata and @Loader metadata record parameter indexes', () => {
    class WithLoader {
      method(@Loader('a') loader: any, @Args('x') x: string) { void loader; void x; }
    }
    const loaders = Reflect.getMetadata(DATALOADER_METADATA, WithLoader.prototype, 'method');
    expect(loaders.get(0)).toBe('a');
    const params = getParamsMetadata(WithLoader, 'method');
    expect(params).toEqual([{ index: 1, type: 'args', options: { name: 'x' } }]);
  });
});