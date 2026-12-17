import 'reflect-metadata';
import { Module, type DynamicModule } from '@galaxy-stack/orbit-core';
import { GraphQLSchema, GraphQLError, parse, validate, execute, specifiedRules } from 'graphql';
import { SchemaBuilder } from '../schema/schema-builder';
import { RESOLVER_METADATA } from '../decorators/resolver.decorators';
import { DataLoaderContext, type DataLoaderFactory } from '../dataloader/context';
import { withSecureHeaders } from '@galaxy-stack/orbit-common';
import { depthLimit, complexityLimit, aliasLimit, blockIntrospection, type GraphQLSecurityOptions } from '../security';
import { DEFAULT_GRAPHQL_SECURITY } from '../security/options';

export interface DataLoaderConfig {
  [name: string]: DataLoaderFactory;
}

export interface GraphQLModuleOptions {
  autoSchemaFile?: string | boolean;
  /** Secure response headers on every GraphQL response. Default: true */
  secureHeaders?: boolean;
  security?: GraphQLSecurityOptions;
  sortSchema?: boolean;
  playground?: boolean;
  introspection?: boolean;
  path?: string;
  context?: (ctx: { request: Request }) => any | Promise<any>;
  formatError?: (error: any) => any;
  resolvers?: any[];
  loaders?: DataLoaderConfig;
  /** Reserved for subscription transport options (graphql-ws). Accepted for config parity; transports are wired via createSubscriptionServer. */
  subscriptions?: Record<string, any>;
}

export interface GraphQLModuleAsyncOptions {
  imports?: any[];
  useFactory: (...args: any[]) => Promise<GraphQLModuleOptions> | GraphQLModuleOptions;
  inject?: any[];
  /** Resolver classes registered eagerly so they can be injected by the container. */
  resolvers?: any[];
}

export const GRAPHQL_OPTIONS = Symbol('GRAPHQL_OPTIONS');
export const GRAPHQL_SCHEMA = Symbol('GRAPHQL_SCHEMA');

export class GraphQLModule {
  /** Builds a fresh schema builder for one module instance (never shared across apps). */
  private static buildSchema(resolvers: any[]): GraphQLSchema {
    const builder = new SchemaBuilder();
    for (const resolver of resolvers) {
      if (!resolver) continue;
      if (typeof resolver === 'object') {
        builder.addResolver(resolver);
      } else if (typeof resolver === 'function') {
        // Class supplied asynchronously via useFactory (not pre-registered as a provider).
        builder.addResolver(new resolver());
      }
    }
    return builder.build();
  }

  static forRoot(options: GraphQLModuleOptions = {}): DynamicModule {
    const resolvers = options.resolvers || [];

    return {
      module: GraphQLModule,
      global: true,
      providers: [
        {
          provide: GRAPHQL_OPTIONS,
          useValue: {
            path: '/graphql',
            playground: true,
            introspection: true,
            ...options,
          },
        },
        // Resolver classes are registered as providers so constructor
        // dependencies are resolved through the DI container.
        ...resolvers,
        {
          provide: GRAPHQL_SCHEMA,
          useFactory: (...instances: any[]) => this.buildSchema(instances),
          inject: resolvers.length > 0 ? resolvers : [],
        },
        {
          provide: 'GraphQLHandler',
          useFactory: (schema: GraphQLSchema, opts: GraphQLModuleOptions) => {
            return new GraphQLHandler(schema, opts);
          },
          inject: [GRAPHQL_SCHEMA, GRAPHQL_OPTIONS],
        },
      ],
      exports: [GRAPHQL_SCHEMA, GRAPHQL_OPTIONS, 'GraphQLHandler', ...resolvers],
    };
  }

  static forRootAsync(options: GraphQLModuleAsyncOptions): DynamicModule {
    const resolvers = options.resolvers || [];
    return {
      module: GraphQLModule,
      global: true,
      imports: options.imports || [],
      providers: [
        {
          provide: GRAPHQL_OPTIONS,
          useFactory: options.useFactory,
          inject: options.inject || [],
        },
        ...resolvers,
        {
          provide: GRAPHQL_SCHEMA,
          useFactory: (schemaOpts: GraphQLModuleOptions, ...instances: any[]) => {
            const registered = instances.length > 0 ? instances : (schemaOpts.resolvers || []);
            return this.buildSchema(registered);
          },
          inject: [GRAPHQL_OPTIONS, ...resolvers],
        },
        {
          provide: 'GraphQLHandler',
          useFactory: (schema: GraphQLSchema, opts: GraphQLModuleOptions) => {
            return new GraphQLHandler(schema, opts);
          },
          inject: [GRAPHQL_SCHEMA, GRAPHQL_OPTIONS],
        },
      ],
      exports: [GRAPHQL_SCHEMA, GRAPHQL_OPTIONS, 'GraphQLHandler', ...resolvers],
    };
  }
}

export class GraphQLHandler {
  constructor(
    private readonly schema: GraphQLSchema,
    private readonly options: GraphQLModuleOptions
  ) {}

  /** Built executable schema — used by orbit-devtools schema explorer. */
  getSchema(): GraphQLSchema {
    return this.schema;
  }

  private wrap(response: Response): Response {
    if (this.options.secureHeaders === false) return response;
    return withSecureHeaders(response);
  }

  private createLoaderContext(): DataLoaderContext {
    const ctx = new DataLoaderContext();
    const loaders = this.options.loaders || {};
    
    for (const [name, factory] of Object.entries(loaders)) {
      ctx.registerLoader(name, factory);
    }
    
    return ctx;
  }

  async handle(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = this.options.path || '/graphql';

    if (url.pathname !== path) {
      return new Response('Not Found', { status: 404 });
    }

    if (request.method === 'GET' && this.options.playground) {
      return this.servePlayground();
    }

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    let body: any;
    try {
      body = await request.json();
    } catch {
      return this.badRequest(new GraphQLError('Invalid JSON body: expected a JSON object with a "query" field.'));
    }

    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return this.badRequest(new GraphQLError('GraphQL request body must be a JSON object.'));
    }

    const { query, variables, operationName } = body as { query?: unknown; variables?: any; operationName?: string };
    if (typeof query !== 'string' || query.trim().length === 0) {
      return this.badRequest(new GraphQLError('Must provide query string.'));
    }

    let document: ReturnType<typeof parse>;
    try {
      document = parse(query);
    } catch (error: any) {
      return this.badRequest(error);
    }

    try {
      // Security rules are added on top of the GraphQL specification rules;
      // passing only custom rules would silently disable unknown-field /
      // missing-argument / type validation.
      const validationErrors = validate(
        this.schema,
        document,
        [...specifiedRules, ...this.buildSecurityRules()]
      );

      if (validationErrors.length > 0) {
        return this.wrap(new Response(
          JSON.stringify({
            errors: validationErrors.map(e => this.formatError(e)),
          }),
          {
            status: 400,
            headers: { 'Content-Type': 'application/json' },
          }
        ));
      }

      const loaderContext = this.createLoaderContext();

      const userContext = this.options.context
        ? await this.options.context({ request })
        : {};

      const context = {
        request,
        loaders: loaderContext,
        ...userContext,
      };

      const result = await execute({
        schema: this.schema,
        document,
        contextValue: context,
        variableValues: variables,
        operationName,
      });

      if (result.errors) {
        result.errors = result.errors.map(e => this.formatError(e)) as any;
      }

      return this.wrap(new Response(JSON.stringify(result), {
        headers: { 'Content-Type': 'application/json' },
      }));
    } catch (error: any) {
      // Context factories and unexpected execution failures surface as a
      // structured GraphQL error payload; keep 500 for true server faults.
      return this.wrap(new Response(
        JSON.stringify({
          errors: [this.formatError(error)],
        }),
        {
          status: 500,
          headers: { 'Content-Type': 'application/json' },
        }
      ));
    }
  }

  private badRequest(error: any): Response {
    return this.wrap(new Response(
      JSON.stringify({ errors: [this.formatError(error)] }),
      {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      }
    ));
  }

  private buildSecurityRules(): any[] {
    const sec: GraphQLSecurityOptions = this.options.security || {};
    const introspection = this.options.introspection !== false;
    const disableIntrospection = sec.disableIntrospection ?? !introspection;
    const rules: any[] = [
      depthLimit(sec.maxDepth ?? DEFAULT_GRAPHQL_SECURITY.maxDepth),
      complexityLimit({
        maxComplexity: sec.maxComplexity ?? DEFAULT_GRAPHQL_SECURITY.maxComplexity,
        fieldCosts: sec.fieldCosts,
        listFactors: sec.listFactors,
      }),
      aliasLimit(sec.maxAliases ?? DEFAULT_GRAPHQL_SECURITY.maxAliases),
    ];
    if (disableIntrospection) {
      rules.push(blockIntrospection());
    }
    return rules;
  }

  private formatError(error: any): any {
    if (this.options.formatError) {
      return this.options.formatError(error);
    }
    return {
      message: error.message,
      locations: error.locations,
      path: error.path,
    };
  }

  private servePlayground(): Response {
    const html = `
<!DOCTYPE html>
<html>
<head>
  <title>GraphQL Playground</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/graphiql@3/graphiql.min.css" />
</head>
<body style="margin: 0;">
  <div id="graphiql" style="height: 100vh;"></div>
  <script crossorigin src="https://unpkg.com/react@18/umd/react.production.min.js"></script>
  <script crossorigin src="https://unpkg.com/react-dom@18/umd/react-dom.production.min.js"></script>
  <script crossorigin src="https://cdn.jsdelivr.net/npm/graphiql@3/graphiql.min.js"></script>
  <script>
    const fetcher = GraphiQL.createFetcher({ url: '${this.options.path || '/graphql'}' });
    ReactDOM.createRoot(document.getElementById('graphiql')).render(
      React.createElement(GraphiQL, { fetcher })
    );
  </script>
</body>
</html>`;

    return new Response(html, {
      headers: { 'Content-Type': 'text/html' },
    });
  }
}