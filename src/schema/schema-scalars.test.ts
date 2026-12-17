import { describe, test, expect } from 'bun:test';
import 'reflect-metadata';
import { graphql } from 'graphql';
import { Injectable } from '@galaxy-stack/orbit-core';
import { Resolver, Query, Mutation, ResolveField } from '../decorators/resolver.decorators';
import { Args, Parent, Context } from '../decorators/param.decorators';
import {
  ObjectType,
  InputType,
  Field,
  registerEnumType,
} from '../decorators/type.decorators';
import { SchemaBuilder } from './schema-builder';
import { ID, Int, Float } from '../scalars';
import { GraphQLModule, GraphQLHandler } from '../module/graphql.module';

enum Role {
  ADMIN = 'ADMIN',
  USER = 'USER',
}
registerEnumType(Role, { name: 'Role', description: 'User role' });

@ObjectType()
class User {
  @Field(() => ID)
  id!: string;

  @Field(() => Int, { nullable: true })
  age?: number;

  @Field(() => Float, { nullable: true })
  score?: number;

  @Field(() => Role)
  role!: Role;

  @Field()
  createdAt!: Date;

  @Field()
  active!: boolean;

  @Field()
  display!: string;
}

@InputType()
class CreateUserInput {
  @Field()
  name!: string;

  @Field(() => Int, { nullable: true })
  age?: number;

  @Field(() => Role, { nullable: true })
  role?: Role;
}

@Resolver(() => User)
class UserResolver {
  @Query(() => User)
  user(@Args('id', { type: () => ID }) id: string, @Context() ctx: any): User {
    return {
      id,
      age: 3,
      score: 1.5,
      role: Role.ADMIN,
      createdAt: new Date('2024-01-01T00:00:00Z'),
      active: true,
      display: '',
      ctxUser: ctx?.user,
    } as any;
  }

  @Mutation(() => User)
  createUser(@Args('input') input: CreateUserInput): User {
    return {
      id: '1',
      age: input.age,
      role: input.role ?? Role.USER,
      createdAt: new Date('2024-01-01T00:00:00Z'),
      active: true,
      display: '',
    };
  }

  @ResolveField(() => String)
  display(@Parent() user: User): string {
    return `user-${user.id}-${user.age}`;
  }
}

function makeSchema() {
  const builder = new SchemaBuilder();
  builder.addResolver(new UserResolver());
  return builder.build();
}

describe('SchemaBuilder scalars & inference', () => {
  test('ID/Int/Float scalar symbols map to GraphQL scalars instead of crashing', () => {
    const schema = makeSchema();
    const userField = schema.getQueryType()!.getFields()['user'];
    // Arguments follow GraphQL/Nest convention: non-null unless `nullable: true`.
    expect(String(userField.args[0].type)).toBe('ID!');

    const userType = schema.getType('User') as any;
    const fields = userType.getFields();
    expect(String(fields.id.type)).toBe('ID!');
    expect(String(fields.age.type)).toBe('Int');
    expect(String(fields.score.type)).toBe('Float');
  });

  test('design:type drives inference for Date/Boolean/Number/Enum fields', () => {
    const schema = makeSchema();
    const userType = schema.getType('User') as any;
    const fields = userType.getFields();
    expect(String(fields.createdAt.type)).toBe('DateTime!');
    expect(String(fields.active.type)).toBe('Boolean!');
    expect(String(fields.role.type)).toBe('Role!');

    const roleType = schema.getType('Role') as any;
    expect(roleType.getValues().map((v: any) => v.name)).toEqual(['ADMIN', 'USER']);
  });

  test('DateTime scalar serializes Date as ISO and parses strings', async () => {
    const schema = makeSchema();
    const res = await graphql({
      schema,
      source: '{ user(id: "7") { id age score role createdAt active display } }',
    });
    expect(res.errors).toBeUndefined();
    expect(res.data?.user).toEqual({
      id: '7',
      age: 3,
      score: 1.5,
      role: 'ADMIN',
      createdAt: '2024-01-01T00:00:00.000Z',
      active: true,
      display: 'user-7-3',
    });
  });

  test('@ResolveField injects @Parent() and overrides the default property resolver', async () => {
    const schema = makeSchema();
    const res = await graphql({ schema, source: '{ user(id: "9") { display } }' });
    expect(res.errors).toBeUndefined();
    expect((res.data as any)?.user.display).toBe('user-9-3');
  });

  test('@Args infers @InputType from design:paramtypes when type is omitted', async () => {
    const schema = makeSchema();
    const mutation = schema.getMutationType()!.getFields()['createUser'];
    expect(String(mutation.args[0].type)).toBe('CreateUserInput!');

    const res = await graphql({
      schema,
      source: 'mutation { createUser(input: { name: "a", age: 4, role: ADMIN }) { id age role } }',
    });
    expect(res.errors).toBeUndefined();
    expect(res.data?.createUser).toEqual({ id: '1', age: 4, role: 'ADMIN' });
  });

  test('explicit @Args options still win over inference', () => {
    const builder = new SchemaBuilder();
    @Resolver()
    class ExplicitResolver {
      @Query(() => String)
      hello(@Args('count', { type: () => Int }) count: number) {
        return String(count);
      }
    }
    builder.addResolver(new ExplicitResolver());
    const schema = builder.build();
    expect(String(schema.getQueryType()!.getFields()['hello'].args[0].type)).toBe('Int!');
  });

  test('@Context passes execution context to resolvers', async () => {
    const schema = makeSchema();
    const res = await graphql({
      schema,
      source: '{ user(id: "1") { id } }',
      contextValue: { user: 'kevin' },
    });
    expect(res.errors).toBeUndefined();
    expect((res.data as any)?.user.id).toBe('1');
  });
});

@Injectable()
class GreetingService {
  greet(name: string) {
    return `hello ${name}`;
  }
}

@Resolver()
class DiResolver {
  constructor(private readonly greetings: GreetingService) {}

  @Query(() => String)
  hello(@Args('name') name: string) {
    return this.greetings.greet(name);
  }
}

describe('GraphQLModule resolver DI', () => {
  test('forRoot registers resolvers as providers so constructor deps resolve', async () => {
    const dynamic = GraphQLModule.forRoot({
      resolvers: [DiResolver],
      security: { maxDepth: 5 },
    });
    expect(dynamic.providers?.some((p: any) => p === DiResolver || p?.provide === DiResolver)).toBe(true);
    expect(dynamic.exports).toContain(DiResolver);

    const { Container } = await import('@galaxy-stack/orbit-core');
    const container = new Container();
    for (const provider of dynamic.providers as any[]) {
      container.register(provider);
    }
    container.register(GreetingService);
    const schemaToken = (dynamic.providers as any[]).find(
      (p) => typeof p === 'object' && typeof p.useFactory === 'function' && Array.isArray(p.inject) && p.inject.length > 0
    );
    const built = await container.resolve(schemaToken.provide);
    expect(built).toBeDefined();

    const handler = (await container.resolve('GraphQLHandler')) as GraphQLHandler;
    expect(handler).toBeInstanceOf(GraphQLHandler);
    const response = await handler.handle(
      new Request('http://localhost/graphql', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query: '{ hello(name: "orbit") }' }),
      })
    );
    const body = await response.json();
    expect(body.errors).toBeUndefined();
    expect(body.data.hello).toBe('hello orbit');
  });
});