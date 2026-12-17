import {
  type ValidationContext,
  type ASTVisitor,
  type FieldNode,
  type FragmentDefinitionNode,
  type OperationDefinitionNode,
  type SelectionNode,
  GraphQLError,
  Kind,
} from 'graphql';

/**
 * Rejects queries that nest selections deeper than maxDepth.
 * Protects against deeply-nested query attacks that exhaust the resolver stack.
 */
export function depthLimit(maxDepth: number) {
  return (context: ValidationContext): ASTVisitor => {
    const definedFragments = new Map<string, FragmentDefinitionNode>();
    for (const def of context.getDocument().definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION) {
        definedFragments.set(def.name.value, def);
      }
    }

    // Relative depth of each fragment (measured from depth 0). Caching the
    // relative value keeps reuse at different nesting levels correct.
    const fragmentRelativeDepths = new Map<string, number>();
    const visiting = new Set<string>();

    const fragmentRelativeDepth = (name: string): number | undefined => {
      const cached = fragmentRelativeDepths.get(name);
      if (cached !== undefined) return cached;
      const frag = definedFragments.get(name);
      if (!frag || visiting.has(name)) return undefined;
      visiting.add(name);
      const relative = measureSelections(frag.selectionSet.selections, 0);
      visiting.delete(name);
      fragmentRelativeDepths.set(name, relative);
      return relative;
    };

    const measureSelections = (
      selections: readonly SelectionNode[],
      depth: number
    ): number => {
      let deepest = depth;
      for (const node of selections) {
        if (node.kind === Kind.FIELD) {
          const field = node as FieldNode;
          if (field.name.value === '__typename') continue;
          deepest = Math.max(deepest, measureSelections(field.selectionSet?.selections ?? [], depth + 1));
        } else if (node.kind === Kind.INLINE_FRAGMENT) {
          deepest = Math.max(deepest, measureSelections(node.selectionSet.selections, depth));
        } else if (node.kind === Kind.FRAGMENT_SPREAD) {
          const relative = fragmentRelativeDepth(node.name.value);
          if (relative === undefined) continue;
          deepest = Math.max(deepest, depth + relative);
        }
      }
      return deepest;
    };

    return {
      OperationDefinition(node: OperationDefinitionNode) {
        const depth = measureSelections(node.selectionSet.selections, 0);
        if (depth > maxDepth) {
          context.reportError(
            new GraphQLError(
              `Query exceeds maximum depth of ${maxDepth} (got ${depth}).`,
              { nodes: node }
            )
          );
        }
      },
    };
  };
}

/**
 * Rejects queries whose cumulative complexity exceeds maxComplexity.
 * Complexity = sum of field costs across the query. List fields multiply
 * the cost of their child selections by their factor (default 10) to model
 * N+1 fan-out.
 */
export interface ComplexityOptions {
  maxComplexity: number;
  defaultFieldCost?: number;
  defaultListFactor?: number;
  fieldCosts?: Record<string, number>;
  listFactors?: Record<string, number>;
}

export function complexityLimit(options: ComplexityOptions) {
  const {
    maxComplexity,
    defaultFieldCost = 1,
    defaultListFactor = 10,
    fieldCosts = {},
    listFactors = {},
  } = options;

  return (context: ValidationContext): ASTVisitor => {
    const definedFragments = new Map<string, FragmentDefinitionNode>();
    for (const def of context.getDocument().definitions) {
      if (def.kind === Kind.FRAGMENT_DEFINITION) {
        definedFragments.set(def.name.value, def);
      }
    }

    // Relative cost of each fragment at multiplier 1. Cost scales linearly with
    // the multiplier, so reusing a fragment at any multiplier is exact.
    const fragmentRelativeCosts = new Map<string, number>();
    const visiting = new Set<string>();

    const fragmentRelativeCost = (name: string): number | undefined => {
      const cached = fragmentRelativeCosts.get(name);
      if (cached !== undefined) return cached;
      const frag = definedFragments.get(name);
      if (!frag || visiting.has(name)) return undefined;
      visiting.add(name);
      const relative = measureSelections(frag.selectionSet.selections, 1);
      visiting.delete(name);
      fragmentRelativeCosts.set(name, relative);
      return relative;
    };

    const measureSelections = (
      selections: readonly SelectionNode[],
      multiplier: number
    ): number => {
      let total = 0;
      for (const node of selections) {
        if (node.kind === Kind.FIELD) {
          const field = node as FieldNode;
          if (field.name.value === '__typename') continue;
          const cost = fieldCosts[field.name.value] ?? defaultFieldCost;
          const factor = field.selectionSet
            ? (listFactors[field.name.value] ?? defaultListFactor)
            : 1;
          const childCost = field.selectionSet
            ? measureSelections(field.selectionSet.selections, multiplier * factor)
            : 0;
          total += cost * multiplier + childCost;
        } else if (node.kind === Kind.INLINE_FRAGMENT) {
          total += measureSelections(node.selectionSet.selections, multiplier);
        } else if (node.kind === Kind.FRAGMENT_SPREAD) {
          const relative = fragmentRelativeCost(node.name.value);
          if (relative !== undefined) {
            total += relative * multiplier;
          }
        }
      }
      return total;
    };

    return {
      OperationDefinition(node: OperationDefinitionNode) {
        const complexity = measureSelections(node.selectionSet.selections, 1);
        if (complexity > maxComplexity) {
          context.reportError(
            new GraphQLError(
              `Query complexity ${complexity} exceeds maximum of ${maxComplexity}.`,
              { nodes: node }
            )
          );
        }
      },
    };
  };
}

/**
 * Rejects queries using more than maxAliases aliases on the same root field,
 * mitigating alias-based resource exhaustion.
 */
export function aliasLimit(maxAliases: number) {
  return (context: ValidationContext): ASTVisitor => {
    let aliasCount = 0;
    return {
      Field(node: FieldNode) {
        if (node.alias) {
          aliasCount++;
          if (aliasCount > maxAliases) {
            context.reportError(
              new GraphQLError(
                `Query exceeds maximum of ${maxAliases} aliases.`,
                { nodes: node }
              )
            );
          }
        }
      },
    };
  };
}

/**
 * Rejects any query referencing __schema or __type meta-fields.
 * Enable when introspection is disabled in production.
 */
export function blockIntrospection() {
  return (context: ValidationContext): ASTVisitor => {
    return {
      Field(node: FieldNode) {
        if (node.name.value === '__schema' || node.name.value === '__type') {
          context.reportError(
            new GraphQLError('GraphQL introspection is disabled.', { nodes: node })
          );
        }
      },
    };
  };
}