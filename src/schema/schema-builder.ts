import 'reflect-metadata';
import {
  GraphQLSchema,
  GraphQLObjectType,
  GraphQLInputObjectType,
  GraphQLString,
  GraphQLInt,
  GraphQLFloat,
  GraphQLBoolean,
  GraphQLID,
  GraphQLList,
  GraphQLNonNull,
  GraphQLFieldConfig,
  GraphQLInputFieldConfig,
  GraphQLEnumType,
  GraphQLInterfaceType,
  GraphQLScalarType,
  GraphQLType,
  GraphQLOutputType,
  GraphQLInputType,
} from 'graphql';
import {
  OBJECT_TYPE_METADATA,
  INPUT_TYPE_METADATA,
  INTERFACE_TYPE_METADATA,
  ARGS_TYPE_METADATA,
  ENUM_METADATA,
  FIELD_METADATA,
  type FieldMetadata,
} from '../decorators/type.decorators';
import { ID as OrbitID, Int as OrbitInt, Float as OrbitFloat } from '../scalars';
import {
  RESOLVER_METADATA,
  QUERY_METADATA,
  MUTATION_METADATA,
  SUBSCRIPTION_METADATA,
  RESOLVE_FIELD_METADATA,
  type ResolverMethodMetadata,
} from '../decorators/resolver.decorators';
import { getParamsMetadata } from '../decorators/param.decorators';
import { DATALOADER_METADATA, DataLoaderContext } from '../dataloader/context';
import {
  getGuards,
  getInterceptors,
  getParamMetadata,
  type ParamMetadata as RouteParamMetadata,
} from '@galaxy-stack/orbit-common';
import {
  GraphQLEnhancerRuntime,
  applyCommonParameterDecorators,
  resolveGraphQLEnhancerRuntime,
  type GraphQLExecutionContext,
} from '../module/graphql-enhancers';

export interface SchemaGraphNode {
  name: string;
  kind: 'query' | 'mutation' | 'subscription' | 'input' | 'type';
  fields: Array<{ name: string; type: string }>;
}

export interface SchemaGraphEdge {
  from: string;
  to: string;
  via: string;
}

export interface SchemaGraph {
  nodes: SchemaGraphNode[];
  edges: SchemaGraphEdge[];
}

const roots = new Set(['Query', 'Mutation', 'Subscription']);

/**
 * ISO-8601 DateTime scalar used for Date properties/arguments when no
 * explicit typeFn is supplied.
 */
export const GraphQLDateTime = new GraphQLScalarType({
  name: 'DateTime',
  description: 'ISO-8601 date-time string',
  serialize(value: any): string {
    if (value instanceof Date) return value.toISOString();
    if (typeof value === 'string' || typeof value === 'number') {
      return new Date(value).toISOString();
    }
    return String(value);
  },
  parseValue(value: any): Date {
    return value instanceof Date ? value : new Date(value);
  },
  parseLiteral(ast: any): Date | null {
    if (ast && (ast.kind === 'StringValue' || ast.kind === 'IntValue')) {
      return new Date(ast.value);
    }
    return null;
  },
});

function isEnumType(type: any): boolean {
  if (type === null || type === undefined) return false;
  if (typeof type !== 'object' && typeof type !== 'function') return false;
  try {
    return Reflect.getMetadata(ENUM_METADATA, type) !== undefined;
  } catch {
    return false;
  }
}

interface ResolveFieldEntry {
  resolver: any;
  methodName: string;
}

export class SchemaBuilder {
  private objectTypes: Map<any, GraphQLObjectType> = new Map();
  private inputTypes: Map<any, GraphQLInputObjectType> = new Map();
  private enumTypes: Map<any, GraphQLEnumType> = new Map();
  private interfaceTypes: Map<any, GraphQLInterfaceType> = new Map();
  private resolvers: any[] = [];
  private resolveFields: Map<any, Map<string, ResolveFieldEntry>> = new Map();

  addResolver(resolver: any): void {
    this.resolvers.push(resolver);
  }

  build(): GraphQLSchema {
    const queryFields: Record<string, GraphQLFieldConfig<any, any>> = {};
    const mutationFields: Record<string, GraphQLFieldConfig<any, any>> = {};
    const subscriptionFields: Record<string, GraphQLFieldConfig<any, any>> = {};

    for (const resolver of this.resolvers) {
      const resolverClass = resolver.constructor;

      const queries: ResolverMethodMetadata[] = 
        Reflect.getMetadata(QUERY_METADATA, resolverClass) || [];
      
      const mutations: ResolverMethodMetadata[] = 
        Reflect.getMetadata(MUTATION_METADATA, resolverClass) || [];

      const subscriptions: ResolverMethodMetadata[] = 
        Reflect.getMetadata(SUBSCRIPTION_METADATA, resolverClass) || [];

      for (const query of queries) {
        const fieldName = query.options.name || query.methodName;
        queryFields[fieldName] = this.buildFieldConfig(resolver, query);
      }

      for (const mutation of mutations) {
        const fieldName = mutation.options.name || mutation.methodName;
        mutationFields[fieldName] = this.buildFieldConfig(resolver, mutation);
      }

      for (const subscription of subscriptions) {
        const fieldName = subscription.options.name || subscription.methodName;
        subscriptionFields[fieldName] = this.buildSubscriptionConfig(resolver, subscription);
      }

      const resolveFields: ResolverMethodMetadata[] =
        Reflect.getMetadata(RESOLVE_FIELD_METADATA, resolverClass) || [];
      if (resolveFields.length > 0) {
        const resolverMeta = Reflect.getMetadata(RESOLVER_METADATA, resolverClass);
        const targetType = resolverMeta?.typeFunc ? resolverMeta.typeFunc() : undefined;
        if (targetType) {
          let byField = this.resolveFields.get(targetType);
          if (!byField) {
            byField = new Map();
            this.resolveFields.set(targetType, byField);
          }
          for (const rf of resolveFields) {
            const fieldName = (rf.options as any)?.name || rf.methodName;
            byField.set(fieldName, { resolver, methodName: rf.methodName });
          }
          const objectMeta = Reflect.getMetadata(OBJECT_TYPE_METADATA, targetType);
          if (objectMeta && !this.objectTypes.has(targetType)) {
            this.buildObjectType(targetType);
          }
        }
      }
    }

    const schemaConfig: any = {};

    if (Object.keys(queryFields).length > 0) {
      schemaConfig.query = new GraphQLObjectType({
        name: 'Query',
        fields: queryFields,
      });
    }

    if (Object.keys(mutationFields).length > 0) {
      schemaConfig.mutation = new GraphQLObjectType({
        name: 'Mutation',
        fields: mutationFields,
      });
    }

    if (Object.keys(subscriptionFields).length > 0) {
      schemaConfig.subscription = new GraphQLObjectType({
        name: 'Subscription',
        fields: subscriptionFields,
      });
    }

    this.builtSchema = new GraphQLSchema(schemaConfig);
    return this.builtSchema;
  }

  private buildFieldConfig(
    resolver: any,
    metadata: ResolverMethodMetadata
  ): GraphQLFieldConfig<any, any> {
    const returnType = this.applyOutputNullability(
      this.getReturnType(metadata),
      metadata.options as any
    );

    return {
      type: returnType,
      description: metadata.options.description,
      deprecationReason: (metadata.options as any).deprecationReason,
      args: this.buildArgs(resolver.constructor, metadata.methodName),
      resolve: (root, args, context, info) =>
        this.invokeResolver(resolver, metadata.methodName, { root, args, context, info }),
    };
  }

  /**
   * True when the resolver method (or its class) carries @UseGuards() /
   * @UseInterceptors() metadata. Used to decide whether an execution context
   * must be created even outside GraphQLHandler.
   */
  private hasLocalEnhancers(resolverClass: any, methodName: string): boolean {
    const proto = resolverClass?.prototype;
    if (!proto) return false;
    try {
      return getGuards(proto, methodName).length > 0 || getInterceptors(proto, methodName).length > 0;
    } catch {
      return false;
    }
  }

  private hasCommonParams(resolverClass: any, methodName: string): boolean {
    const proto = resolverClass?.prototype;
    if (!proto) return false;
    try {
      return getParamMetadata(proto, methodName).length > 0;
    } catch {
      return false;
    }
  }

  /**
   * Run global -> module -> class -> method guards/interceptors around one
   * resolver call and resolve both GraphQL and Orbit/common parameter
   * decorators (e.g. @Args, @CurrentUser, @Headers, @Req). When no enhancer
   * applies, the resolver is invoked directly with zero context overhead.
   */
  private async invokeResolver(
    resolver: any,
    methodName: string,
    graphqlCtx: { root: any; args: any; context: any; info: any },
    runtime?: GraphQLEnhancerRuntime
  ): Promise<any> {
    const resolverClass = resolver.constructor;
    const handler = resolverClass?.prototype?.[methodName] ?? resolver[methodName];
    const hasLocal = this.hasLocalEnhancers(resolverClass, methodName);
    const hasCommonParams = this.hasCommonParams(resolverClass, methodName);
    const effectiveRuntime =
      runtime ?? resolveGraphQLEnhancerRuntime(graphqlCtx.info, graphqlCtx.context, hasLocal || hasCommonParams);

    const invoke = async (executionContext?: GraphQLExecutionContext) => {
      const params = await this.resolveParams(resolverClass, methodName, graphqlCtx, executionContext);
      return resolver[methodName](...params);
    };

    if (!effectiveRuntime) {
      return invoke(undefined);
    }

    // Zero-overhead path: no guard/interceptor anywhere and no Orbit/common
    // parameter decorators on this field — call the resolver directly.
    if (!hasCommonParams && !effectiveRuntime.hasEnhancements(hasLocal)) {
      return invoke(undefined);
    }

    return effectiveRuntime.run(
      {
        resolverClass,
        methodName,
        handler,
        root: graphqlCtx.root,
        args: graphqlCtx.args,
        context: graphqlCtx.context,
        info: graphqlCtx.info,
        hasLocal,
        hasCommonParams,
      },
      invoke
    );
  }

  private buildSubscriptionConfig(
    resolver: any,
    metadata: ResolverMethodMetadata
  ): GraphQLFieldConfig<any, any> {
    const returnType = this.applyOutputNullability(
      this.getReturnType(metadata),
      metadata.options as any
    );
    const options = metadata.options as any;

    return {
      type: returnType,
      description: metadata.options.description,
      args: this.buildArgs(resolver.constructor, metadata.methodName),
      subscribe: async (root, args, context, info) => {
        const iterator = await this.invokeResolver(resolver, metadata.methodName, {
          root,
          args,
          context,
          info,
        });
        if (!options.filter || !iterator) return iterator;
        return this.filterAsyncIterator(iterator, options.filter, args, context, info);
      },
      resolve: (payload: any, args: any, context: any, info: any) => {
        if (typeof options.resolve === 'function') {
          return options.resolve(payload, args, context, info);
        }
        return payload;
      },
    };
  }

  /**
   * Output root fields are non-null by default; `nullable: true` unwraps the
   * NonNull wrapper. An explicit GraphQLNonNull supplied by the caller is
   * always preserved.
   */
  private applyOutputNullability(type: GraphQLOutputType, options: any): GraphQLOutputType {
    const base = type instanceof GraphQLNonNull ? type.ofType : type;
    return options?.nullable === true ? base : new GraphQLNonNull(base as any);
  }

  private filterAsyncIterator(
    iterator: AsyncIterator<any>,
    filter: (payload: any, variables: any, context: any, info?: any) => boolean | Promise<boolean>,
    args: any,
    context: any,
    info: any
  ): AsyncIterator<any> {
    const filtered: AsyncIterableIterator<any> = {
      async next(): Promise<IteratorResult<any>> {
        while (true) {
          const result = await iterator.next();
          if (result.done) return result;
          let keep = false;
          try {
            keep = await filter(result.value, args, context, info);
          } catch {
            keep = false;
          }
          if (keep) return result;
        }
      },
      async return(): Promise<IteratorResult<any>> {
        if (typeof iterator.return === 'function') {
          return iterator.return();
        }
        return { value: undefined, done: true };
      },
      async throw(error?: any): Promise<IteratorResult<any>> {
        if (typeof iterator.throw === 'function') {
          return iterator.throw(error);
        }
        throw error;
      },
      [Symbol.asyncIterator]() {
        return this;
      },
    };
    return filtered;
  }

  private getReturnType(metadata: ResolverMethodMetadata): GraphQLOutputType {
    if (metadata.typeFn) {
      return this.convertToGraphQLType(metadata.typeFn()) as GraphQLOutputType;
    }
    return GraphQLString;
  }

  private buildArgs(
    resolverClass: any,
    methodName: string
  ): Record<string, any> {
    const paramsMetadata = getParamsMetadata(resolverClass, methodName);
    const paramTypes: any[] =
      Reflect.getMetadata('design:paramtypes', resolverClass.prototype, methodName) || [];
    const args: Record<string, any> = {};
    const handledIndexes = new Set<number>();

    for (const param of paramsMetadata) {
      if (param.type !== 'args') continue;
      handledIndexes.add(param.index);

      if (param.options && typeof param.options !== 'string' && param.options.name) {
        const options = param.options;
        const argName = options.name as string;
        const explicit = options.type ? options.type() : undefined;
        const inferred = paramTypes[param.index];
        const argType = explicit
          ? this.convertToGraphQLInputType(explicit)
          : inferred && inferred !== Object
            ? this.convertToGraphQLInputType(inferred)
            : GraphQLString;
        const inputType = this.applyInputNullability(argType, options);
        args[argName] = {
          type: inputType,
          description: options.description,
          defaultValue: options.defaultValue,
        };
        continue;
      }

      // @Args() with no name (or a bare name) bound to an @ArgsType() class:
      // expand the class fields as top-level GraphQL arguments.
      const inferred = paramTypes[param.index];
      if (inferred && inferred !== Object && Reflect.getMetadata(ARGS_TYPE_METADATA, inferred)) {
        const expanded = this.buildArgsFromArgsType(inferred);
        Object.assign(args, expanded);
        continue;
      }

      // @Args('name') with no @ArgsType class: single argument from its name.
      if (typeof param.options === 'string' && param.options.length > 0) {
        const inputType = this.applyInputNullability(
          inferred && inferred !== Object ? this.convertToGraphQLInputType(inferred) : GraphQLString,
          {}
        );
        args[param.options] = { type: inputType };
      }
    }

    return args;
  }

  private applyInputNullability(type: GraphQLInputType, options: any): GraphQLInputType {
    const base = type instanceof GraphQLNonNull ? type.ofType : type;
    // Arguments are non-null by default; pass `nullable: true` to make them optional.
    return options?.nullable === true ? (base as GraphQLInputType) : new GraphQLNonNull(base as any);
  }

  /** Expand an @ArgsType() class into argument configs (used by @Args() without a name). */
  private buildArgsFromArgsType(argsType: any): Record<string, any> {
    const fields: FieldMetadata[] = Reflect.getMetadata(FIELD_METADATA, argsType) || [];
    const result: Record<string, any> = {};

    for (const field of fields) {
      const rawType = field.typeFn
        ? this.convertToGraphQLInputType(field.typeFn())
        : field.designType
          ? this.convertToGraphQLInputType(field.designType)
          : GraphQLString;
      const name = field.name || field.propertyKey;
      const type = field.nullable ? rawType : new GraphQLNonNull(rawType as any);
      result[name] = {
        type,
        description: field.description,
        defaultValue: field.defaultValue,
      };
    }

    return result;
  }

  private async resolveParams(
    resolverClass: any,
    methodName: string,
    ctx: { root: any; args: any; context: any; info: any },
    executionContext?: GraphQLExecutionContext
  ): Promise<any[]> {
    const paramsMetadata = getParamsMetadata(resolverClass, methodName);
    const paramTypes = Reflect.getMetadata('design:paramtypes', resolverClass.prototype, methodName) || [];

    const loaderMetadata: Map<number, string> =
      Reflect.getMetadata(DATALOADER_METADATA, resolverClass.prototype, methodName) || new Map();

    const commonMetadata: RouteParamMetadata[] = executionContext
      ? getParamMetadata(resolverClass.prototype, methodName)
      : [];

    let maxIndex = paramTypes.length - 1;
    for (const param of paramsMetadata) maxIndex = Math.max(maxIndex, param.index);
    for (const [index] of loaderMetadata) maxIndex = Math.max(maxIndex, index);
    for (const param of commonMetadata) maxIndex = Math.max(maxIndex, param.index);
    const params: any[] = new Array(Math.max(0, maxIndex + 1)).fill(undefined);

    const loadedArgs = ctx.args ?? {};

    for (const param of paramsMetadata) {
      switch (param.type) {
        case 'args': {
          const rawName = typeof param.options === 'string'
            ? param.options
            : param.options?.name;
          const argName = rawName || (typeof param.options === 'object' ? param.options?.name : undefined);
          if (argName) {
            params[param.index] = loadedArgs[argName];
          } else {
            params[param.index] = loadedArgs;
          }
          break;
        }
        case 'context':
          if (typeof param.options === 'string') {
            params[param.index] = ctx.context[param.options];
          } else {
            params[param.index] = ctx.context;
          }
          break;
        case 'root':
        case 'parent':
          params[param.index] = ctx.root;
          break;
        case 'info':
          params[param.index] = ctx.info;
          break;
      }
    }

    for (const [index, loaderName] of loaderMetadata) {
      const loaderContext: DataLoaderContext | undefined = ctx.context?.loaders;
      if (loaderContext) {
        params[index] = loaderContext.getLoader(loaderName);
      }
    }

    // Orbit/common parameter decorators (@CurrentUser, @Req, @Headers, @Ip,
    // @Session, createParamDecorator) resolved against the GraphQL execution
    // context after guards have run (so e.g. request.user is populated).
    if (executionContext && commonMetadata.length > 0) {
      await applyCommonParameterDecorators(params, commonMetadata, executionContext);
    }

    return params;
  }

  private scalarType(type: any): GraphQLType | undefined {
    if (type === String || type === 'String') return GraphQLString;
    if (type === Number || type === 'Number') return GraphQLFloat;
    if (type === Boolean || type === 'Boolean') return GraphQLBoolean;
    if (type === Date) return GraphQLDateTime;
    if (type === 'ID' || type === OrbitID || (typeof type === 'symbol' && type.description === 'ID')) return GraphQLID;
    if (type === 'Int' || type === OrbitInt || (typeof type === 'symbol' && type.description === 'Int')) return GraphQLInt;
    if (type === 'Float' || type === OrbitFloat || (typeof type === 'symbol' && type.description === 'Float')) return GraphQLFloat;
    if (type && typeof type === 'object' && (typeof type.serialize === 'function' || typeof type.ofType !== 'undefined' || type.constructor?.name?.startsWith('GraphQL'))) {
      return type as GraphQLType;
    }
    return undefined;
  }

  private buildEnumType(enumType: any): GraphQLEnumType {
    if (this.enumTypes.has(enumType)) {
      return this.enumTypes.get(enumType)!;
    }
    const meta = Reflect.getMetadata(ENUM_METADATA, enumType) || {};
    const valuesMap: Record<string, { description?: string; deprecationReason?: string }> =
      meta.valuesMap || {};
    const values: Record<string, { value: any; description?: string; deprecationReason?: string }> = {};

    for (const [key, val] of Object.entries(enumType)) {
      if (typeof val === 'number' && !Number.isNaN(Number(key))) continue;
      if (typeof val !== 'string' && typeof val !== 'number') continue;
      values[key] = {
        value: val,
        description: valuesMap[key]?.description,
        deprecationReason: valuesMap[key]?.deprecationReason,
      };
    }

    const enumTypeDef = new GraphQLEnumType({
      name: meta.name || enumType.name || 'OrbitEnum',
      description: meta.description,
      values,
    });
    this.enumTypes.set(enumType, enumTypeDef);
    return enumTypeDef;
  }

  private convertToGraphQLType(type: any): GraphQLType {
    const scalar = this.scalarType(type);
    if (scalar) return scalar;

    if (Array.isArray(type)) {
      return new GraphQLList(this.convertToGraphQLType(type[0]));
    }

    if (isEnumType(type)) {
      return this.buildEnumType(type);
    }

    if (this.objectTypes.has(type)) {
      return this.objectTypes.get(type)!;
    }

    if (typeof type === 'function') {
      const objectTypeMeta = Reflect.getMetadata(OBJECT_TYPE_METADATA, type);
      if (objectTypeMeta) {
        return this.buildObjectType(type);
      }
      const interfaceMeta = Reflect.getMetadata(INTERFACE_TYPE_METADATA, type);
      if (interfaceMeta) {
        return this.buildInterfaceType(type);
      }
    }

    return GraphQLString;
  }

  private convertToGraphQLInputType(type: any): GraphQLInputType {
    const scalar = this.scalarType(type);
    if (scalar) return scalar as GraphQLInputType;

    if (Array.isArray(type)) {
      return new GraphQLList(this.convertToGraphQLInputType(type[0]));
    }

    if (isEnumType(type)) {
      return this.buildEnumType(type);
    }

    if (this.inputTypes.has(type)) {
      return this.inputTypes.get(type)!;
    }

    if (typeof type === 'function') {
      const inputTypeMeta = Reflect.getMetadata(INPUT_TYPE_METADATA, type);
      if (inputTypeMeta) {
        return this.buildInputType(type);
      }
    }

    return GraphQLString;
  }

  private buildObjectType(type: any): GraphQLObjectType {
    if (this.objectTypes.has(type)) {
      return this.objectTypes.get(type)!;
    }

    const metadata = Reflect.getMetadata(OBJECT_TYPE_METADATA, type);
    const fields: FieldMetadata[] = Reflect.getMetadata(FIELD_METADATA, type) || [];

    const objectType = new GraphQLObjectType({
      name: metadata.name,
      description: metadata.description,
      interfaces: () => (metadata.interfaces || []).map((iface: any) => this.buildInterfaceType(iface)),
      fields: () => {
        const graphqlFields: Record<string, GraphQLFieldConfig<any, any>> = {};

        for (const field of fields) {
          const fieldType = field.typeFn
            ? this.convertToGraphQLType(field.typeFn())
            : field.designType
              ? this.convertToGraphQLType(field.designType)
              : GraphQLString;

          graphqlFields[field.name || field.propertyKey] = {
            type: field.nullable ? fieldType : new GraphQLNonNull(fieldType) as any,
            description: field.description,
            deprecationReason: field.deprecationReason,
            resolve: (parent) => parent[field.propertyKey],
          };
        }

        // Attach methods decorated with @ResolveField() registered for this type.
        const resolveEntries = this.resolveFields.get(type);
        if (resolveEntries) {
          for (const [fieldName, entry] of resolveEntries) {
            const existing = graphqlFields[fieldName];
            if (!existing) continue;
            const meta = (Reflect.getMetadata(RESOLVE_FIELD_METADATA, entry.resolver.constructor) || [])
              .find((m: ResolverMethodMetadata) => m.methodName === entry.methodName);
            existing.resolve = (root: any, args: any, context: any, info: any) =>
              this.invokeResolver(entry.resolver, entry.methodName, { root, args, context, info });
            if (meta) {
              const options = meta.options as any;
              if (options.description) existing.description = options.description;
              if (options.nullable === true && existing.type instanceof GraphQLNonNull) {
                existing.type = existing.type.ofType;
              }
              if (options.complexity !== undefined) {
                (existing as any).extensions = { ...(existing as any).extensions, complexity: options.complexity };
              }
            }
          }
        }

        return graphqlFields;
      },
    });

    this.objectTypes.set(type, objectType);
    return objectType;
  }

  private buildInputType(type: any): GraphQLInputObjectType {
    if (this.inputTypes.has(type)) {
      return this.inputTypes.get(type)!;
    }

    const metadata = Reflect.getMetadata(INPUT_TYPE_METADATA, type);
    const fields: FieldMetadata[] = Reflect.getMetadata(FIELD_METADATA, type) || [];

    const inputType = new GraphQLInputObjectType({
      name: metadata.name,
      description: metadata.description,
      fields: () => {
        const graphqlFields: Record<string, GraphQLInputFieldConfig> = {};

        for (const field of fields) {
          const fieldType = field.typeFn
            ? this.convertToGraphQLInputType(field.typeFn())
            : field.designType
              ? this.convertToGraphQLInputType(field.designType)
              : GraphQLString;

          graphqlFields[field.name || field.propertyKey] = {
            type: field.nullable ? fieldType : new GraphQLNonNull(fieldType) as any,
            description: field.description,
            defaultValue: field.defaultValue,
          };
        }

        return graphqlFields;
      },
    });

    this.inputTypes.set(type, inputType);
    return inputType;
  }

  private buildInterfaceType(type: any): GraphQLInterfaceType {
    if (this.interfaceTypes.has(type)) {
      return this.interfaceTypes.get(type)!;
    }
    const metadata = Reflect.getMetadata(INTERFACE_TYPE_METADATA, type);
    const fields: FieldMetadata[] = Reflect.getMetadata(FIELD_METADATA, type) || [];

    const interfaceType = new GraphQLInterfaceType({
      name: metadata.name,
      description: metadata.description,
      fields: () => {
        const graphqlFields: Record<string, GraphQLFieldConfig<any, any>> = {};
        for (const field of fields) {
          const fieldType = field.typeFn
            ? this.convertToGraphQLType(field.typeFn())
            : field.designType
              ? this.convertToGraphQLType(field.designType)
              : GraphQLString;
          graphqlFields[field.name || field.propertyKey] = {
            type: field.nullable ? fieldType : new GraphQLNonNull(fieldType) as any,
            description: field.description,
            deprecationReason: field.deprecationReason,
          };
        }
        return graphqlFields;
      },
      resolveType: (value: any) => value?.__typename,
    });
    this.interfaceTypes.set(type, interfaceType);
    return interfaceType;
  }

  /** Build a graph representation of the composed schema for devtools visualization. */
  schemaGraph(): SchemaGraph {
    if (!this.builtSchema) {
      this.build();
    }
    const schema = this.builtSchema!;
    const typeMap = schema.getTypeMap();
    const builtins = new Set([
      '__Schema', '__Type', '__TypeKind', '__Field', '__InputValue', '__EnumValue',
      '__Directive', '__DirectiveLocation', 'String', 'Boolean', 'Int', 'Float', 'ID',
    ]);

    const nodes: SchemaGraphNode[] = [];
    const edges: SchemaGraphEdge[] = [];
    const roots = new Set(
      ['Query', 'Mutation', 'Subscription'].filter((n) => typeMap[n])
    );

    for (const [name, type] of Object.entries(typeMap)) {
      if (name.startsWith('__') || builtins.has(name)) continue;
      const kind = name === 'Query' ? 'query'
        : name === 'Mutation' ? 'mutation'
        : name === 'Subscription' ? 'subscription'
        : typeMap[name] instanceof GraphQLInputObjectType ? 'input'
        : 'type';
      const fields: Array<{ name: string; type: string }> = [];
      if (
        type instanceof GraphQLObjectType ||
        type instanceof GraphQLInputObjectType ||
        type instanceof GraphQLInterfaceType
      ) {
        for (const [fieldName, field] of Object.entries(type.getFields())) {
          const fieldType = String(field.type).replace(/[[\]!]/g, '');
          fields.push({ name: fieldName, type: fieldType });
        }
      }
      nodes.push({ name, kind, fields });
    }

    // edges: root type -> its top-level field's return type + input arg types
    for (const rootName of roots) {
      const rootType = typeMap[rootName];
      if (!(rootType instanceof GraphQLObjectType)) continue;
      for (const [fieldName, field] of Object.entries(rootType.getFields())) {
        const returnType = String(field.type).replace(/[[\]!]/g, '');
        if (!builtins.has(returnType) && typeMap[returnType]) {
          edges.push({ from: rootName, to: returnType, via: fieldName });
        }
        for (const arg of field.args ?? []) {
          const argType = String(arg.type).replace(/[[\]!]/g, '');
          if (typeMap[argType] instanceof GraphQLInputObjectType) {
            edges.push({ from: rootName, to: argType, via: `${fieldName}(${arg.name})` });
          }
        }
      }
    }
    void roots;

    // object -> object relations (non-root) + argument input type edges
    for (const node of nodes) {
      const type = typeMap[node.name];
      if (!(type instanceof GraphQLObjectType) || roots.has(node.name)) continue;
      for (const [fieldName, field] of Object.entries(type.getFields())) {
        const returnType = String(field.type).replace(/[[\]!]/g, '');
        if (!builtins.has(returnType) && typeMap[returnType]) {
          edges.push({ from: node.name, to: returnType, via: fieldName });
        }
        for (const arg of field.args ?? []) {
          const argType = String(arg.type).replace(/[[\]!]/g, '');
          if (typeMap[argType] instanceof GraphQLInputObjectType) {
            edges.push({ from: node.name, to: argType, via: `${fieldName}(${arg.name})` });
          }
        }
      }
    }

    return { nodes, edges };
  }

  private builtSchema?: GraphQLSchema;

}