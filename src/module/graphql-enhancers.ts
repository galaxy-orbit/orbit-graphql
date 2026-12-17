import 'reflect-metadata';
import { GraphQLError } from 'graphql';
import { OrbitResponse } from '@galaxy-stack/orbit-core';
import type { Container, OrbitApplication, Type } from '@galaxy-stack/orbit-core';
import {
  APP_GUARD,
  APP_INTERCEPTOR,
  ParamType,
  getGuards,
  getInterceptors,
  getParamMetadata,
  type CallHandler,
  type ExecutionContext,
  type HttpArgumentsHost,
  type ParamMetadata,
  type RpcArgumentsHost,
  type WsArgumentsHost,
} from '@galaxy-stack/orbit-common';

/**
 * Key used to hand the per-request enhancer runtime to resolver wrappers
 * through the GraphQL context object. Enumerable symbols would leak into
 * user resolvers that spread the context, so the property is attached as
 * non-enumerable (see `attachGraphQLRuntime`).
 */
export const GRAPHQL_RUNTIME_KEY = Symbol.for('@galaxy-stack/orbit-graphql:runtime');

export interface GraphQLEnhancerConfig {
  /** Guards applied to every resolver field (after app globals, before class/method guards). */
  guards?: any[];
  /** Interceptors applied to every resolver field (after app globals, before class/method interceptors). */
  interceptors?: any[];
}

export interface GraphQLEnhancerRuntimeOptions {
  application?: OrbitApplication;
  container?: Container;
  options?: GraphQLEnhancerConfig;
  request?: Request;
  response?: OrbitResponse;
}

export interface GraphQLResolverRunInput {
  resolverClass: any;
  methodName: string;
  handler: Function;
  root: any;
  args: any;
  context: any;
  info: any;
  hasLocal?: boolean;
  hasCommonParams?: boolean;
}

export type GraphQLResolverInvoke = (executionContext?: GraphQLExecutionContext) => Promise<any>;

export interface GraphQLExecutionContextInput {
  resolverClass: any;
  methodName: string;
  handler: Function;
  graphql: { root: any; args: any; context: any; info: any };
  request?: any;
  response?: any;
}

function isWebRequest(value: any): value is Request {
  if (!value || typeof value !== 'object') return false;
  if (typeof Request !== 'undefined' && value instanceof Request) return true;
  return typeof value.url === 'string' && typeof value.headers?.get === 'function';
}

/**
 * Pick the HTTP request a GraphQL resolver should see. Order:
 * per-request runtime -> context.request / context.req -> context itself when
 * it looks like a Request -> empty object.
 */
export function resolveGraphQLRequest(context: any, runtime?: GraphQLEnhancerRuntime): any {
  if (runtime?.request !== undefined && runtime?.request !== null) return runtime.request;
  const candidate = context?.request ?? context?.req;
  if (candidate !== undefined && candidate !== null) return candidate;
  if (context && (typeof context.headers?.get === 'function' || typeof context.url === 'string')) {
    return context;
  }
  return {};
}

/** Build a GraphQL-flavored execution context usable by HTTP guards/interceptors. */
export function createGraphQLExecutionContext(input: GraphQLExecutionContextInput): GraphQLExecutionContext {
  return new GraphQLExecutionContext(input);
}

/**
 * ExecutionContext exposed to guards and interceptors around GraphQL resolver
 * invocations. Mirrors the HTTP context contract closely enough for
 * @galaxy-stack/orbit-auth (AuthGuard/JwtAuthGuard/@Public/@Roles/@CurrentUser)
 * and @galaxy-stack/orbit-throttler to work unchanged:
 *  - getClass()    -> resolver constructor
 *  - getHandler()  -> resolver prototype method (decorator metadata lives there)
 *  - getRequest()  -> the HTTP Request when invoked through GraphQLHandler
 *  - getResponse() -> per-request OrbitResponse (headers merged into the response)
 *  - getType()     -> 'graphql'
 */
export class GraphQLExecutionContext implements ExecutionContext {
  readonly resolverClass: any;
  readonly methodName: string;
  readonly handler: Function;
  readonly request: any;
  readonly response: any;
  readonly graphql: { root: any; args: any; context: any; info: any };
  private readonly args: any[];

  constructor(input: GraphQLExecutionContextInput) {
    this.resolverClass = input.resolverClass;
    this.methodName = input.methodName;
    this.handler = input.handler;
    this.graphql = input.graphql || { root: undefined, args: {}, context: {}, info: undefined };
    this.request = input.request !== undefined ? input.request : resolveGraphQLRequest(this.graphql.context);
    const contextResponse = this.graphql.context?.response;
    const isController = contextResponse && typeof contextResponse.header === 'function';
    this.response = input.response !== undefined
      ? input.response
      : (isController ? contextResponse : new OrbitResponse(isWebRequest(this.request) ? this.request : undefined));
    this.args = [this.graphql.root, this.graphql.args, this.graphql.context, this.graphql.info];
  }

  getRequest<T = any>(): T {
    return this.request as T;
  }

  getResponse<T = any>(): T {
    return this.response as T;
  }

  getHandler(): Function {
    return this.handler;
  }

  getClass<T = any>(): Type<T> {
    return this.resolverClass as Type<T>;
  }

  getArgs<T extends any[] = any[]>(): T {
    return this.args as T;
  }

  getArgByIndex<T = any>(index: number): T {
    return this.args[index] as T;
  }

  getType<T extends string = string>(): T {
    return 'graphql' as T;
  }

  switchToHttp(): HttpArgumentsHost {
    return {
      getRequest: <T = any>() => this.request as T,
      getResponse: <T = any>() => this.response as T,
      getNext: <T = any>() => (() => undefined) as T,
    };
  }

  switchToRpc(): RpcArgumentsHost {
    return {
      getData: <T = any>() => (this.graphql.root !== undefined ? this.graphql.root : this.graphql.args) as T,
      getContext: <T = any>() => this.graphql.context as T,
    };
  }

  switchToWs(): WsArgumentsHost {
    return {
      getData: <T = any>() => (this.graphql.root !== undefined ? this.graphql.root : this.graphql.args) as T,
      getClient: <T = any>() => undefined as T,
      getPattern: <T = any>() => this.graphql.info?.fieldName as T,
    };
  }
}

// ---------------------------------------------------------------------------
// HTTP adapter helpers for common parameter decorators (@CurrentUser, @Req,
// @Headers, @Ip, @Session, @HostParam). GraphQL has no route params/body, so
// only request-scoped decorators are meaningful and are resolved here.
// ---------------------------------------------------------------------------

function normalizeRequestHeaders(request: any): Record<string, string> {
  const raw = request?.headers;
  if (!raw) return {};
  const out: Record<string, string> = {};
  if (typeof raw.entries === 'function') {
    for (const [key, value] of raw.entries()) out[String(key).toLowerCase()] = String(value);
    return out;
  }
  if (typeof raw === 'object') {
    for (const key of Object.keys(raw)) {
      const value = raw[key];
      if (value === undefined || value === null) continue;
      out[key.toLowerCase()] = Array.isArray(value) ? value.join(', ') : String(value);
    }
  }
  return out;
}

function readRequestHeader(request: any, name: string): string | undefined {
  return normalizeRequestHeaders(request)[name.toLowerCase()];
}

function resolveHostParamValue(property: string | undefined, request: any): any {
  let host = '';
  try {
    host = new URL(request.url).hostname;
  } catch {
    host = readRequestHeader(request, 'host') || '';
  }
  const hostHeader = readRequestHeader(request, 'host');
  if (!property) return host;
  if (property === 'host') return host;
  if (property === 'hostname') return hostHeader || host;
  const parts = host.split('.');
  // HostParam('sub') -> first label for sub.example.com (NestJS semantics).
  if (parts.length > 1) return parts[0];
  return undefined;
}

function resolveIpValue(request: any): string {
  // Same contract as the HTTP @Ip() decorator: first X-Forwarded-For entry,
  // otherwise "unknown".
  const headers = normalizeRequestHeaders(request);
  const forwarded = headers['x-forwarded-for']?.split(',')[0]?.trim();
  return forwarded || 'unknown';
}

const sessionStore = new WeakMap<object, Record<string, any>>();

function resolveSessionValue(request: any): Record<string, any> {
  const existing = request?.session ?? request?.__session;
  if (existing && typeof existing === 'object') return existing;
  if (request && (typeof request === 'object' || typeof request === 'function')) {
    let session = sessionStore.get(request);
    if (!session) {
      session = {};
      sessionStore.set(request, session);
      try {
        request.__session = session;
      } catch {
        // non-extensible request — the WeakMap keeps the session per request
      }
    }
    return session;
  }
  return {};
}

/**
 * Resolve Orbit/common parameter decorators (@CurrentUser, @Req, @Headers,
 * @Ip, @Session, @HostParam, createParamDecorator) into the resolver argument
 * array. Values are written by declared parameter index.
 */
export async function applyCommonParameterDecorators(
  params: any[],
  metadata: ParamMetadata[],
  executionContext: GraphQLExecutionContext
): Promise<void> {
  const request = executionContext.getRequest();
  for (const param of metadata) {
    switch (param.type) {
      case ParamType.CUSTOM: {
        if (param.hostParam) {
          params[param.index] = resolveHostParamValue(param.data, request);
        } else if (typeof param.factory === 'function') {
          params[param.index] = await param.factory(param.data, executionContext);
        } else {
          params[param.index] = undefined;
        }
        break;
      }
      case ParamType.REQUEST:
        params[param.index] = request;
        break;
      case ParamType.RESPONSE:
        params[param.index] = executionContext.getResponse();
        break;
      case ParamType.HEADERS: {
        const headers = normalizeRequestHeaders(request);
        params[param.index] = param.data ? headers[String(param.data).toLowerCase()] : headers;
        break;
      }
      case ParamType.IP:
        params[param.index] = resolveIpValue(request);
        break;
      case ParamType.SESSION:
        params[param.index] = resolveSessionValue(request);
        break;
      default:
        // BODY / QUERY / PARAM / FILE / FILES have no HTTP route counterpart
        // over GraphQL; existing GraphQL decorators (@Args) own those values.
        break;
    }
  }
}

// ---------------------------------------------------------------------------
// Error mapping: HttpException-compatible errors become GraphQL extensions.
// ---------------------------------------------------------------------------

const STATUS_ERROR_CODES: Record<number, string> = {
  400: 'BAD_REQUEST',
  401: 'UNAUTHENTICATED',
  402: 'PAYMENT_REQUIRED',
  403: 'FORBIDDEN',
  404: 'NOT_FOUND',
  405: 'METHOD_NOT_ALLOWED',
  406: 'NOT_ACCEPTABLE',
  408: 'REQUEST_TIMEOUT',
  409: 'CONFLICT',
  410: 'GONE',
  413: 'PAYLOAD_TOO_LARGE',
  415: 'UNSUPPORTED_MEDIA_TYPE',
  422: 'UNPROCESSABLE_ENTITY',
  429: 'TOO_MANY_REQUESTS',
  500: 'INTERNAL_SERVER_ERROR',
  501: 'NOT_IMPLEMENTED',
  502: 'BAD_GATEWAY',
  503: 'SERVICE_UNAVAILABLE',
  504: 'GATEWAY_TIMEOUT',
};

export function graphQLStatusCodeToErrorCode(status: number): string {
  return STATUS_ERROR_CODES[status] ?? `HTTP_${status}`;
}

function readHttpStatus(error: any): number | undefined {
  const candidates: any[] = [];
  if (typeof error?.getStatus === 'function') {
    try {
      candidates.push(error.getStatus());
    } catch {
      // ignore broken getStatus()
    }
  }
  candidates.push(error?.statusCode, error?.status);
  for (const candidate of candidates) {
    if (typeof candidate === 'number' && Number.isFinite(candidate) && candidate >= 400 && candidate <= 599) {
      return candidate;
    }
  }
  return undefined;
}

function createForbiddenError(): GraphQLError {
  return new GraphQLError('Forbidden resource', {
    extensions: { code: 'FORBIDDEN', statusCode: 403 },
  });
}

/**
 * Enrich a GraphQLError produced by graphql-js with extensions derived from an
 * HTTP-style originalError (e.g. an HttpException surfaced through an async
 * stream error). Errors that already carry extensions, and plain errors, are
 * returned unchanged.
 */
export function enrichGraphQLError(error: any): any {
  if (!error || typeof error !== 'object') return error;
  const existing = error.extensions;
  if (existing && typeof existing === 'object' && Object.keys(existing).length > 0) {
    return error;
  }
  const original = error.originalError && error.originalError !== error ? error.originalError : error;
  const normalized = normalizeGraphQLEnhancerError(original);
  const extensions = (normalized as any)?.extensions;
  if (extensions && typeof extensions === 'object' && Object.keys(extensions).length > 0) {
    if (error.extensions && typeof error.extensions === 'object') {
      Object.assign(error.extensions, extensions);
    } else {
      try {
        error.extensions = { ...extensions };
      } catch {
        // immutable error — nothing else we can do
      }
    }
  }
  return error;
}

/**
 * Attach GraphQL extensions ({ code, statusCode, ... }) to an HTTP-style error
 * thrown by a guard, interceptor or resolver. Plain errors pass through
 * untouched so GraphQL keeps its default error shape.
 */
export function normalizeGraphQLEnhancerError(error: any): any {
  if (!error || typeof error !== 'object') return error;
  const status = readHttpStatus(error);
  if (status === undefined) return error;

  const existing = (error as any).extensions;
  const baseExtensions: Record<string, any> =
    existing && typeof existing === 'object' && !Array.isArray(existing) ? existing : {};
  const code = typeof baseExtensions.code === 'string' && baseExtensions.code.length > 0
    ? baseExtensions.code
    : graphQLStatusCodeToErrorCode(status);
  const extensions: Record<string, any> = { ...baseExtensions, code, statusCode: status };
  if ((error as any).retryAfter !== undefined) extensions.retryAfter = (error as any).retryAfter;
  if ((error as any).throttler !== undefined) extensions.throttler = (error as any).throttler;

  try {
    (error as any).extensions = extensions;
    return error;
  } catch {
    return new GraphQLError(
      typeof (error as any).message === 'string' ? (error as any).message : 'Internal Server Error',
      {
        extensions,
        originalError: error instanceof Error ? error : undefined,
      }
    );
  }
}

// ---------------------------------------------------------------------------
// Runtime registry (schema -> runtime, per-request runtime attached to context)
// ---------------------------------------------------------------------------

const schemaRuntimes = new WeakMap<object, GraphQLEnhancerRuntime>();

/** Associate a runtime with a built schema (used when no request context is available). */
export function registerGraphQLRuntime(schema: any, runtime: GraphQLEnhancerRuntime): void {
  if (schema && (typeof schema === 'object' || typeof schema === 'function')) {
    schemaRuntimes.set(schema, runtime);
  }
}

export function getRegisteredGraphQLRuntime(schema: any): GraphQLEnhancerRuntime | undefined {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) return undefined;
  return schemaRuntimes.get(schema);
}

/** Attach the per-request runtime to a GraphQL context object without making it enumerable. */
export function attachGraphQLRuntime(context: any, runtime: GraphQLEnhancerRuntime): void {
  if (!context || typeof context !== 'object') return;
  try {
    Object.defineProperty(context, GRAPHQL_RUNTIME_KEY, {
      value: runtime,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  } catch {
    try {
      (context as any)[GRAPHQL_RUNTIME_KEY] = runtime;
    } catch {
      // frozen context — wrappers fall back to the schema-level runtime
    }
  }
}

/**
 * Resolve the runtime for one resolver invocation. Prefers the per-request
 * runtime attached to the context, then the schema registry. When the schema
 * has local enhancers or common parameter decorators but was built outside a
 * GraphQLHandler (e.g. raw graphql() execution), a dependency-free runtime is
 * created and cached on the schema so guards still execute.
 */
export function resolveGraphQLEnhancerRuntime(
  info: any,
  context: any,
  needsRuntime: boolean
): GraphQLEnhancerRuntime | undefined {
  const fromContext = context && typeof context === 'object' ? (context as any)[GRAPHQL_RUNTIME_KEY] : undefined;
  if (fromContext instanceof GraphQLEnhancerRuntime) return fromContext;
  const schema = info?.schema;
  const registered = getRegisteredGraphQLRuntime(schema);
  if (registered) return registered;
  if (!needsRuntime) return undefined;
  const runtime = new GraphQLEnhancerRuntime();
  registerGraphQLRuntime(schema, runtime);
  return runtime;
}

// ---------------------------------------------------------------------------
// Runtime
// ---------------------------------------------------------------------------

function flattenEnhancers(values: any[], out: any[] = []): any[] {
  for (const value of values) {
    if (Array.isArray(value)) {
      flattenEnhancers(value, out);
    } else if (value !== undefined && value !== null) {
      out.push(value);
    }
  }
  return out;
}

function readAppGlobalEnhancers(application: any): { tokens: Record<string, any[]>; instances: Record<string, any[]> } | undefined {
  if (!application) return undefined;
  // Prefer the live registry (zero allocation): useGlobalGuards()/useGlobalInterceptors()
  // mutate these arrays in place, so a reference stays current for later requests.
  const raw = application.globalEnhancers;
  if (raw && raw.tokens && raw.instances) return raw;
  if (typeof application.getGlobalEnhancers === 'function') {
    try {
      const globals = application.getGlobalEnhancers();
      if (globals && globals.tokens && globals.instances) return globals;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Executes global + module + resolver class/method guards and interceptors
 * around GraphQL resolver calls. Also resolves Orbit/common parameter
 * decorators through the GraphQL execution context.
 */
export class GraphQLEnhancerRuntime {
  readonly application?: OrbitApplication;
  readonly container?: Container;
  readonly options: GraphQLEnhancerConfig;
  readonly request?: Request;
  readonly response?: OrbitResponse;

  private containerSize = -1;
  private containerTokens: { guards: any[]; interceptors: any[] } = { guards: [], interceptors: [] };

  constructor(options: GraphQLEnhancerRuntimeOptions = {}) {
    this.application = options.application;
    this.container = options.container;
    this.options = options.options ?? {};
    this.request = options.request;
    this.response = options.response;
  }

  /** Derive a runtime bound to one HTTP request/response pair. */
  forRequest(request: Request, response?: OrbitResponse): GraphQLEnhancerRuntime {
    return new GraphQLEnhancerRuntime({
      application: this.application,
      container: this.container,
      options: this.options,
      request,
      response,
    });
  }

  /** True when any guard/interceptor could run for this resolver method. */
  hasEnhancements(hasLocal = false): boolean {
    if (hasLocal) return true;
    return this.hasGlobalKind('guards') || this.hasGlobalKind('interceptors');
  }

  private refreshContainerTokens(): void {
    const map: Map<any, any> | undefined = (this.container as any)?.providersMap;
    if (!map || typeof map.keys !== 'function') return;
    if (map.size === this.containerSize) return;
    this.containerSize = map.size;

    const tokens = Array.from(map.keys());
    const pick = (prefix: string): any[] => {
      const exact: any[] = [];
      const indexed: any[] = [];
      for (const token of tokens) {
        if (typeof token !== 'string') continue;
        if (token === prefix) exact.push(token);
        else if (token.startsWith(`${prefix}#`)) indexed.push(token);
      }
      // APP_* unique tokens (#0, #1, ...) are registered before the canonical
      // alias; use them when present so the alias never double-runs a guard.
      return indexed.length > 0 ? indexed : exact;
    };

    this.containerTokens = { guards: pick(APP_GUARD), interceptors: pick(APP_INTERCEPTOR) };
  }

  private hasGlobalKind(kind: 'guards' | 'interceptors'): boolean {
    const appGlobals = readAppGlobalEnhancers(this.application);
    if (appGlobals) {
      const tokens = appGlobals.tokens?.[kind];
      const instances = appGlobals.instances?.[kind];
      if ((Array.isArray(tokens) && tokens.length > 0) || (Array.isArray(instances) && instances.length > 0)) {
        return true;
      }
    }
    if (this.container) {
      this.refreshContainerTokens();
      if (this.containerTokens[kind].length > 0) return true;
    }
    const configured = kind === 'guards' ? this.options.guards : this.options.interceptors;
    return Array.isArray(configured) && configured.length > 0;
  }

  private collectEntries(kind: 'guards' | 'interceptors'): any[] {
    const entries: any[] = [];
    const appGlobals = readAppGlobalEnhancers(this.application);
    if (appGlobals) {
      const tokens = appGlobals.tokens?.[kind];
      const instances = appGlobals.instances?.[kind];
      if (Array.isArray(tokens)) entries.push(...tokens);
      if (Array.isArray(instances)) entries.push(...instances);
    }
    if (this.container) {
      this.refreshContainerTokens();
      for (const token of this.containerTokens[kind]) {
        if (!entries.includes(token)) entries.push(token);
      }
    }
    const configured = kind === 'guards' ? this.options.guards : this.options.interceptors;
    if (Array.isArray(configured)) entries.push(...configured);
    return entries;
  }

  /** Resolve a guard/interceptor entry (class, instance, or container token). */
  private async resolveEnhancer(target: any): Promise<any> {
    if (target === null || target === undefined) return target;
    if (Array.isArray(target)) {
      const resolved: any[] = [];
      for (const entry of target) resolved.push(await this.resolveEnhancer(entry));
      return resolved;
    }
    if (typeof target === 'function') {
      if (this.container) {
        if (typeof this.container.has === 'function' && this.container.has(target)) {
          return await this.container.resolve(target);
        }
        try {
          // Auto-registers @Injectable classes and resolves their dependencies.
          return await this.container.resolve(target);
        } catch (error) {
          if (Reflect.getMetadata('orbit:injectable', target)) throw error;
          // Not injectable: fall through to manual construction below.
        }
      }
      try {
        return new (target as any)();
      } catch (error: any) {
        throw new Error(
          `Failed to instantiate GraphQL enhancer ${(target as any).name || 'anonymous'}: ${error?.message ?? error}`
        );
      }
    }
    if (typeof target === 'string' || typeof target === 'symbol') {
      if (this.container && typeof this.container.has === 'function' && this.container.has(target)) {
        return await this.container.resolve(target);
      }
      if (this.container && typeof this.container.resolve === 'function') {
        try {
          return await this.container.resolve(target);
        } catch {
          return undefined;
        }
      }
      return undefined;
    }
    return target;
  }

  private async resolveEnhancers(entries: any[]): Promise<any[]> {
    const resolved: any[] = [];
    for (const entry of entries) {
      const value = await this.resolveEnhancer(entry);
      flattenEnhancers([value], resolved);
    }
    return resolved;
  }

  /**
   * Run guards -> interceptors -> resolver invocation. When no enhancer and no
   * common parameter decorator applies, invokes the resolver directly without
   * building an execution context.
   */
  async run(input: GraphQLResolverRunInput, invoke: GraphQLResolverInvoke): Promise<any> {
    const proto = input.resolverClass?.prototype;
    const localGuards = input.hasLocal && proto ? flattenEnhancers(getGuards(proto, input.methodName)) : [];
    const localInterceptors = input.hasLocal && proto ? flattenEnhancers(getInterceptors(proto, input.methodName)) : [];
    const guardEntries = [...this.collectEntries('guards'), ...localGuards];
    const interceptorEntries = [...this.collectEntries('interceptors'), ...localInterceptors];

    if (guardEntries.length === 0 && interceptorEntries.length === 0 && !input.hasCommonParams) {
      try {
        return await invoke(undefined);
      } catch (error) {
        throw normalizeGraphQLEnhancerError(error);
      }
    }

    const executionContext = new GraphQLExecutionContext({
      resolverClass: input.resolverClass,
      methodName: input.methodName,
      handler: input.handler ?? input.resolverClass?.prototype?.[input.methodName] ?? (() => undefined),
      graphql: { root: input.root, args: input.args, context: input.context, info: input.info },
      request: this.request,
      response: this.response,
    });

    try {
      const guards = await this.resolveEnhancers(guardEntries);
      for (const guard of guards) {
        if (typeof guard?.canActivate !== 'function') continue;
        const allowed = await guard.canActivate(executionContext);
        if (!allowed) throw createForbiddenError();
      }

      const interceptors = (await this.resolveEnhancers(interceptorEntries)).filter(
        (interceptor) => typeof interceptor?.intercept === 'function'
      );

      if (interceptors.length === 0) {
        return await invoke(executionContext);
      }

      const createCallHandler = (index: number): CallHandler => ({
        handle: async () => {
          if (index >= interceptors.length) return invoke(executionContext);
          return interceptors[index].intercept(executionContext, createCallHandler(index + 1));
        },
      });

      return await interceptors[0].intercept(executionContext, createCallHandler(1));
    } catch (error) {
      throw normalizeGraphQLEnhancerError(error);
    }
  }
}
