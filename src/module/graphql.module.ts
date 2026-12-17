import 'reflect-metadata';
import {
  Module,
  OrbitApplication,
  OrbitResponse,
  Container,
  Inject,
  Injectable,
  Optional,
  Scope,
  type DynamicModule,
} from '@galaxy-stack/orbit-core';
import { GraphQLSchema, GraphQLError, parse, validate, execute, specifiedRules } from 'graphql';
import { SchemaBuilder } from '../schema/schema-builder';
import { RESOLVER_METADATA } from '../decorators/resolver.decorators';
import { DataLoaderContext, type DataLoaderFactory } from '../dataloader/context';
import { REQUEST, withSecureHeaders } from '@galaxy-stack/orbit-common';
import { depthLimit, complexityLimit, aliasLimit, blockIntrospection, type GraphQLSecurityOptions } from '../security';
import { DEFAULT_GRAPHQL_SECURITY } from '../security/options';
import {
  GraphQLEnhancerRuntime,
  attachGraphQLRuntime,
  enrichGraphQLError,
  normalizeGraphQLEnhancerError,
  registerGraphQLRuntime,
} from './graphql-enhancers';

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
  /**
   * Guards applied to every resolver field, after app-level guards
   * (APP_GUARD / app.useGlobalGuards) and before resolver class/method guards.
   * Entries may be guard instances, guard classes, or container tokens.
   */
  guards?: any[];
  /**
   * Interceptors applied to every resolver field, after app-level interceptors
   * and before resolver class/method interceptors.
   */
  interceptors?: any[];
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
          // useClass (not useFactory) so the container resolves the optional
          // OrbitApplication / Container dependencies that expose app-level
          // global enhancers to GraphQL resolvers.
          provide: 'GraphQLHandler',
          useClass: GraphQLHandler,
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
          // useClass (not useFactory) so the container resolves the optional
          // OrbitApplication / Container dependencies that expose app-level
          // global enhancers to GraphQL resolvers.
          provide: 'GraphQLHandler',
          useClass: GraphQLHandler,
        },
      ],
      exports: [GRAPHQL_SCHEMA, GRAPHQL_OPTIONS, 'GraphQLHandler', ...resolvers],
    };
  }
}

@Injectable()
export class GraphQLHandler {
  private readonly schema: GraphQLSchema;
  private readonly options: GraphQLModuleOptions;
  private readonly application?: OrbitApplication;
  private readonly container?: Container;

  constructor(
    @Inject(GRAPHQL_SCHEMA) schema: GraphQLSchema,
    @Inject(GRAPHQL_OPTIONS) options: GraphQLModuleOptions = {},
    @Optional() @Inject(OrbitApplication) application?: OrbitApplication,
    @Optional() @Inject(Container) container?: Container
  ) {
    this.schema = schema;
    this.options = options;
    this.application = application;
    // Prefer the explicit container token; fall back to the app's container so
    // request-scoped providers still work when only OrbitApplication is wired.
    this.container = container ?? application?.getContainer?.();

    // Register a schema-level runtime so resolvers can run global/module/class/
    // method guards and interceptors even when they are invoked outside
    // handle() (raw graphql() execution, WebSocket subscriptions, tests).
    registerGraphQLRuntime(
      this.schema,
      new GraphQLEnhancerRuntime({
        application: this.application,
        container: this.container,
        options: this.options,
      })
    );
  }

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

  /**
   * Merge headers buffered on the per-request OrbitResponse (set by guards,
   * interceptors or resolvers through @Res()/getResponse()) onto a response.
   */
  private applyResponseController(response: Response, controller: OrbitResponse): Response {
    if (!controller.hasHeaders()) return response;
    try {
      controller.forEachHeader((name, value) => response.headers.set(name, value));
      return response;
    } catch {
      const headers = new Headers(response.headers);
      controller.forEachHeader((name, value) => headers.set(name, value));
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    }
  }

  /**
   * When a resolver (or one of its dependencies) is REQUEST-scoped, this
   * handler is REQUEST-scoped too. A handler resolved once at startup (e.g. in
   * `onModuleInit`) would otherwise keep the schema — and the resolver
   * instances captured inside it — from that first resolution for every later
   * request. Inside a request scope, resolve a fresh per-request handler
   * instead so each request gets its own resolver instances.
   */
  private async resolvePerRequestHandler(): Promise<GraphQLHandler | undefined> {
    const container = this.container as any;
    if (!container || typeof container.isInRequestScope !== 'function' || !container.isInRequestScope()) {
      return undefined;
    }
    if (typeof container.getEffectiveScope !== 'function') return undefined;
    // Older cores expose a private getEffectiveScope(token, wrapper) helper that
    // throws when called with the public single-argument contract. Treat that
    // (and any other lookup failure) as "cannot determine scope" so the handler
    // keeps working against @galaxy-stack/orbit-core 0.3.0.
    let handlerScope: unknown;
    try {
      handlerScope = container.getEffectiveScope('GraphQLHandler');
    } catch {
      return undefined;
    }
    if (handlerScope !== Scope.REQUEST) return undefined;
    try {
      const scoped = (await container.resolve('GraphQLHandler')) as GraphQLHandler | undefined;
      return scoped && scoped !== this ? scoped : undefined;
    } catch {
      return undefined;
    }
  }

  async handle(request: Request): Promise<Response> {
    const container = this.container;
    if (!container || typeof container.runWithRequestScope !== 'function') {
      return this.handleRequest(request);
    }

    // When mounted as an HTTP route, the core pipeline already opened a request
    // scope and bound REQUEST to this same request. Reuse it so REQUEST-scoped
    // providers are shared with the rest of the request; otherwise open one.
    if (container.isInRequestScope()) {
      if (container.getRequestValue(REQUEST) === undefined) {
        container.setRequestValue(REQUEST, request);
      }
      const scopedHandler = await this.resolvePerRequestHandler();
      if (scopedHandler) return scopedHandler.handleRequest(request);
      return this.handleRequest(request);
    }

    return container.runWithRequestScope(async () => {
      container.setRequestValue(REQUEST, request);
      const scopedHandler = await this.resolvePerRequestHandler();
      if (scopedHandler) return scopedHandler.handleRequest(request);
      return this.handleRequest(request);
    });
  }

  private async handleRequest(request: Request): Promise<Response> {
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

    const responseController = new OrbitResponse(request);
    const runtime = new GraphQLEnhancerRuntime({
      application: this.application,
      container: this.container,
      options: this.options,
      request,
      response: responseController,
    });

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
        return this.finalize(
          new Response(
            JSON.stringify({
              errors: validationErrors.map(e => this.formatError(e)),
            }),
            {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }
          ),
          responseController
        );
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
      // Per-request runtime: lets guards/interceptors see this request and
      // buffer response headers. Non-enumerable so user context stays clean.
      attachGraphQLRuntime(context, runtime);

      const result = await execute({
        schema: this.schema,
        document,
        contextValue: context,
        variableValues: variables,
        operationName,
      });

      if (result.errors) {
        result.errors = result.errors.map((error: any) => this.formatError(enrichGraphQLError(error))) as any;
      }

      return this.finalize(
        new Response(JSON.stringify(result), {
          headers: { 'Content-Type': 'application/json' },
        }),
        responseController
      );
    } catch (error: any) {
      // Context factories and unexpected execution failures surface as a
      // structured GraphQL error payload; keep 500 for true server faults.
      return this.finalize(
        new Response(
          JSON.stringify({
            errors: [this.formatError(enrichGraphQLError(normalizeGraphQLEnhancerError(error)))],
          }),
          {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          }
        ),
        responseController
      );
    }
  }

  /** Apply guard/interceptor headers, then default secure headers. */
  private finalize(response: Response, controller: OrbitResponse): Response {
    return this.wrap(this.applyResponseController(response, controller));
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
    const formatted: Record<string, any> = {
      message: error.message,
      locations: error.locations,
      path: error.path,
    };
    // Expose extensions only when populated (e.g. guards throwing
    // UnauthorizedException, ThrottlerGuard 429, or @Catch() filters) so the
    // default error shape is unchanged for plain resolver errors.
    if (
      error.extensions &&
      typeof error.extensions === 'object' &&
      Object.keys(error.extensions).length > 0
    ) {
      formatted.extensions = error.extensions;
    }
    return formatted;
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
