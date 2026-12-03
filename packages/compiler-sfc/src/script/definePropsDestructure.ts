import type {
  BlockStatement,
  Expression,
  Identifier,
  Node,
  ObjectPattern,
  Pattern,
  Program,
  StaticBlock,
  SwitchCase,
  VariableDeclaration,
} from '@babel/types'
import { walk } from 'estree-walker'
import MagicString from 'magic-string'
import {
  BindingTypes,
  TS_NODE_TYPES,
  extractIdentifiers,
  isFunctionType,
  isInDestructureAssignment,
  isReferencedIdentifier,
  isStaticProperty,
  unwrapTSNode,
  walkFunctionParams,
} from '@vue/compiler-dom'
import { genPropsAccessExp } from '@vue/shared'
import { isCallOf, resolveObjectKey } from './utils'
import type { ScriptCompileContext } from './context'
import { DEFINE_PROPS } from './defineProps'
import { DEFINE_MODEL } from './defineModel'

/**
 * Render the structural path of a nested destructuring pattern, e.g.
 * `b` for `{ b }`, `b.c` for `{ b: { c } }` and `[0]` for `[b]`.
 */
function renderPatternPath(node: Node): string {
  if (node.type === 'Identifier') {
    return node.name
  }
  if (node.type === 'ObjectPattern') {
    return node.properties
      .map(prop => {
        if (prop.type === 'RestElement') {
          return `...${(prop.argument as Identifier).name}`
        }
        const key = resolveObjectKey(prop.key, prop.computed) ?? '?'
        const value =
          prop.value.type === 'AssignmentPattern' ? prop.value.left : prop.value
        return value.type === 'Identifier'
          ? key
          : `${key}.${renderPatternPath(value)}`
      })
      .join(', ')
  }
  if (node.type === 'ArrayPattern') {
    return node.elements
      .map((el, i) => {
        if (!el) return ''
        const target = el.type === 'AssignmentPattern' ? el.left : el
        return target.type === 'Identifier'
          ? `[${i}]`
          : `[${i}].${renderPatternPath(target)}`
      })
      .join('')
  }
  return ''
}

/**
 * Build the full property path of an unsupported nested destructure,
 * prefixed with the top-level prop key, e.g. `a.b` / `foo[0]`.
 */
function getNestedDestructurePath(propKey: string, node: Node): string {
  const target = node.type === 'AssignmentPattern' ? node.left : node
  const suffix = renderPatternPath(target)
  if (!suffix) return propKey
  return /^\[/.test(suffix) ? `${propKey}${suffix}` : `${propKey}.${suffix}`
}

/**
 * Collect the leaf binding paths of a runtime destructuring pattern,
 * e.g. `{ foo, bar: { baz } }` -> `['foo', 'bar.baz']`.
 */
function collectPatternPaths(pattern: Pattern): string[] {
  const paths: string[] = []
  const visit = (node: Node, prefix: string) => {
    if (node.type === 'Identifier') {
      paths.push(prefix || node.name)
    } else if (node.type === 'ObjectPattern') {
      for (const prop of node.properties) {
        if (prop.type === 'RestElement') {
          paths.push(
            `${prefix ? `${prefix}.` : ''}...${(prop.argument as Identifier).name}`,
          )
        } else {
          const key = resolveObjectKey(prop.key, prop.computed) ?? '?'
          const value =
            prop.value.type === 'AssignmentPattern'
              ? prop.value.left
              : prop.value
          visit(value, prefix ? `${prefix}.${key}` : key)
        }
      }
    } else if (node.type === 'ArrayPattern') {
      node.elements.forEach((el, i) => {
        if (!el) return
        const target = el.type === 'AssignmentPattern' ? el.left : el
        visit(target, `${prefix}[${i}]`)
      })
    }
  }
  visit(pattern, '')
  return paths
}

/**
 * Detect `const { ... } = props` at the top level of `<script setup>`
 * where `props` is the direct result of a `defineProps()` call. Such
 * runtime destructuring is not compiled by the props destructure
 * transform and would lose reactivity, so report the destructured paths
 * at compile time instead of emitting silent code.
 */
export function checkRuntimePropsDestructure(ctx: ScriptCompileContext): void {
  if (ctx.options.propsDestructure === false) {
    return
  }

  const body = ctx.scriptSetupAst!.body
  const propsResultVars = new Set<string>()

  const collectPropsResultVars = (
    declarations: VariableDeclaration['declarations'],
  ) => {
    for (const decl of declarations) {
      const init = decl.init && unwrapTSNode(decl.init)
      if (
        init &&
        init.type === 'CallExpression' &&
        isCallOf(init, DEFINE_PROPS) &&
        decl.id.type === 'Identifier'
      ) {
        propsResultVars.add(decl.id.name)
      }
    }
  }

  for (const stmt of body) {
    if (stmt.type === 'VariableDeclaration' && !stmt.declare) {
      collectPropsResultVars(stmt.declarations)
    } else if (
      stmt.type === 'ExportNamedDeclaration' &&
      stmt.declaration &&
      stmt.declaration.type === 'VariableDeclaration' &&
      !stmt.declaration.declare
    ) {
      collectPropsResultVars(stmt.declaration.declarations)
    }
  }
  if (!propsResultVars.size) return

  const checkDeclaration = (
    decl: VariableDeclaration['declarations'][number],
  ) => {
    if (decl.id.type !== 'ObjectPattern' && decl.id.type !== 'ArrayPattern') {
      return
    }
    const init = decl.init && unwrapTSNode(decl.init)
    if (init && init.type === 'Identifier' && propsResultVars.has(init.name)) {
      const paths = collectPatternPaths(decl.id)
      ctx.error(
        `Directly destructuring the return value of ${DEFINE_PROPS}() ` +
          `at runtime is not supported in <script setup>: the ` +
          `destructured bindings are plain values and lose reactivity. ` +
          `Use the compile-time destructure form ` +
          `\`const { ... } = ${DEFINE_PROPS}()\` instead.` +
          (paths.length
            ? ` Unsupported runtime destructuring path${
                paths.length > 1 ? 's' : ''
              }: ${paths.join(', ')}.`
            : ''),
        decl.id,
      )
    }
  }

  for (const stmt of body) {
    if (stmt.type === 'VariableDeclaration' && !stmt.declare) {
      stmt.declarations.forEach(checkDeclaration)
    } else if (
      stmt.type === 'ExportNamedDeclaration' &&
      stmt.declaration &&
      stmt.declaration.type === 'VariableDeclaration' &&
      !stmt.declaration.declare
    ) {
      stmt.declaration.declarations.forEach(checkDeclaration)
    }
  }
}

/**
 * Resolve references to sibling destructured props inside the default
 * expression of a destructured prop. The default is codegen'd as a
 * `(props) => ...` factory, so sibling-prop references are rewritten to
 * `props["<public key>"]`. Only the outermost expression scope is
 * resolved: nested functions/classes keep their own scope.
 *
 * Returns the rewritten expression source and whether any reference was
 * rewritten.
 */
export function resolveDestructuredDefault(
  ctx: ScriptCompileContext,
  key: string,
): { code: string; referencesProps: boolean } | undefined {
  const defaultNode = ctx.propsDestructuredBindings[key]?.default
  if (!defaultNode) return undefined

  const localToPublic: Record<string, string> = Object.create(null)
  for (const publicKey in ctx.propsDestructuredBindings) {
    localToPublic[ctx.propsDestructuredBindings[publicKey].local] = publicKey
  }

  const original = ctx.getString(defaultNode)
  const ms = new MagicString(original)
  const parentStack: Node[] = []
  let referencesProps = false
  // Depth of nested function/class scopes and TS type-only subtrees. Only
  // references in the default expression's outermost scope are rewritten
  // into the `(props) => ...` factory.
  let nestedScopeDepth = 0
  let typeScopeDepth = 0

  walk(defaultNode, {
    enter(node: Node, parent: Node | null) {
      if (parent) parentStack.push(parent)

      if (isFunctionType(node) || node.type === 'ClassExpression') {
        nestedScopeDepth++
      }
      if (node.type.startsWith('TS') && !TS_NODE_TYPES.includes(node.type)) {
        typeScopeDepth++
      }

      if (
        node.type === 'Identifier' &&
        nestedScopeDepth === 0 &&
        typeScopeDepth === 0
      ) {
        const publicKey = localToPublic[node.name]
        if (publicKey && isReferencedIdentifier(node, parent, parentStack)) {
          const start = node.start! - defaultNode.start!
          const end = node.end! - defaultNode.start!
          if (isStaticProperty(parent!) && parent.shorthand) {
            // { foo } -> { foo: props["key"] }
            ms.appendRight(end, `: props[${JSON.stringify(publicKey)}]`)
          } else {
            ms.overwrite(start, end, `props[${JSON.stringify(publicKey)}]`)
          }
          referencesProps = true
        }
      }
    },
    leave(node: Node, parent: Node | null) {
      if (isFunctionType(node) || node.type === 'ClassExpression') {
        nestedScopeDepth--
      }
      if (node.type.startsWith('TS') && !TS_NODE_TYPES.includes(node.type)) {
        typeScopeDepth--
      }
      if (parent) parentStack.pop()
    },
  })

  return { code: ms.toString(), referencesProps }
}

export function processPropsDestructure(
  ctx: ScriptCompileContext,
  declId: ObjectPattern,
): void {
  if (ctx.options.propsDestructure === 'error') {
    ctx.error(`Props destructure is explicitly prohibited via config.`, declId)
  } else if (ctx.options.propsDestructure === false) {
    return
  }

  ctx.propsDestructureDecl = declId

  const registerBinding = (
    key: string,
    local: string,
    defaultValue?: Expression,
  ) => {
    ctx.propsDestructuredBindings[key] = { local, default: defaultValue }
    if (local !== key) {
      ctx.bindingMetadata[local] = BindingTypes.PROPS_ALIASED
      ;(ctx.bindingMetadata.__propsAliases ||
        (ctx.bindingMetadata.__propsAliases = {}))[local] = key
    }
  }

  for (const prop of declId.properties) {
    if (prop.type === 'ObjectProperty') {
      const propKey = resolveObjectKey(prop.key, prop.computed)

      if (!propKey) {
        ctx.error(
          `${DEFINE_PROPS}() destructure cannot use computed key.`,
          prop.key,
        )
      }

      if (prop.value.type === 'AssignmentPattern') {
        // default value { foo = 123 }
        const { left, right } = prop.value
        if (left.type !== 'Identifier') {
          ctx.error(
            `${DEFINE_PROPS}() destructure does not support nested patterns.` +
              ` Unsupported nested destructuring path: ` +
              `"${getNestedDestructurePath(propKey, left)}".`,
            left,
          )
        }
        registerBinding(propKey, left.name, right)
      } else if (prop.value.type === 'Identifier') {
        // simple destructure
        registerBinding(propKey, prop.value.name)
      } else {
        ctx.error(
          `${DEFINE_PROPS}() destructure does not support nested patterns.` +
            ` Unsupported nested destructuring path: ` +
            `"${getNestedDestructurePath(propKey, prop.value)}".`,
          prop.value,
        )
      }
    } else {
      // rest spread
      ctx.propsDestructureRestId = (prop.argument as Identifier).name
      // register binding
      ctx.bindingMetadata[ctx.propsDestructureRestId] =
        BindingTypes.SETUP_REACTIVE_CONST
    }
  }
}

/**
 * true -> prop binding
 * false -> local binding
 */
type Scope = Record<string, boolean>

export function transformDestructuredProps(
  ctx: ScriptCompileContext,
  vueImportAliases: Record<string, string>,
): void {
  if (ctx.options.propsDestructure === false) {
    return
  }

  const rootScope: Scope = Object.create(null)
  const scopeStack: Scope[] = [rootScope]
  const functionScopeStack: Scope[] = [rootScope]
  let currentScope: Scope = rootScope
  const excludedIds = new WeakSet<Identifier>()
  const parentStack: Node[] = []
  const propsLocalToPublicMap: Record<string, string> = Object.create(null)
  const modelOptionNodes = new Set<Node>()
  // Nodes inside destructured prop default expressions. Defaults are
  // compiled into the props declaration by genDestructuredDefaultValue
  // and resolved with their own scope, so the body transform must not
  // rewrite identifiers within them.
  const defaultSubtreeNodes = new WeakSet<Node>()
  let currentModelOption: Node | null = null

  for (const key in ctx.propsDestructuredBindings) {
    const { local, default: defaultValue } = ctx.propsDestructuredBindings[key]
    rootScope[local] = true
    propsLocalToPublicMap[local] = key
    if (defaultValue) {
      walk(defaultValue, {
        enter(node: Node) {
          defaultSubtreeNodes.add(node)
        },
      })
    }
  }

  for (const { runtimeOptionNodes } of Object.values(ctx.modelDecls)) {
    for (const node of runtimeOptionNodes) {
      modelOptionNodes.add(node)
    }
  }

  function pushScope(isFunctionScope = false) {
    const scope = (currentScope = Object.create(currentScope))
    scopeStack.push(scope)
    if (isFunctionScope) {
      functionScopeStack.push(scope)
    }
  }

  function popScope(isFunctionScope = false) {
    scopeStack.pop()
    if (isFunctionScope) {
      functionScopeStack.pop()
    }
    currentScope = scopeStack[scopeStack.length - 1] || null
  }

  function registerLocalBinding(id: Identifier, scope = currentScope) {
    excludedIds.add(id)
    if (scope) {
      scope[id.name] = false
    } else {
      ctx.error(
        'registerBinding called without active scope, something is wrong.',
        id,
      )
    }
  }

  function walkScope(
    node: Program | BlockStatement | StaticBlock | SwitchCase,
    isRoot = false,
  ) {
    const body = node.type === 'SwitchCase' ? node.consequent : node.body
    for (const stmt of body) {
      if (stmt.type === 'VariableDeclaration') {
        walkVariableDeclaration(stmt, isRoot)
      } else if (
        stmt.type === 'FunctionDeclaration' ||
        stmt.type === 'ClassDeclaration'
      ) {
        if (stmt.declare || !stmt.id) continue
        registerLocalBinding(stmt.id)
      } else if (
        stmt.type === 'ExportNamedDeclaration' &&
        stmt.declaration &&
        stmt.declaration.type === 'VariableDeclaration'
      ) {
        walkVariableDeclaration(stmt.declaration, isRoot)
      } else if (
        stmt.type === 'LabeledStatement' &&
        stmt.body.type === 'VariableDeclaration'
      ) {
        walkVariableDeclaration(stmt.body, isRoot)
      }
    }
  }

  function walkVariableDeclaration(
    stmt: VariableDeclaration,
    isRoot = false,
    scope = stmt.kind === 'var'
      ? functionScopeStack[functionScopeStack.length - 1]
      : currentScope,
  ) {
    if (stmt.declare) {
      return
    }
    for (const decl of stmt.declarations) {
      const isDefineProps =
        isRoot && decl.init && isCallOf(unwrapTSNode(decl.init), 'defineProps')
      for (const id of extractIdentifiers(decl.id)) {
        if (isDefineProps) {
          // for defineProps destructure, only exclude them since they
          // are already passed in as knownProps
          excludedIds.add(id)
        } else {
          registerLocalBinding(id, scope)
        }
      }
    }
  }

  function walkFunctionScopeVarDeclarations(
    scopeNode: Program | BlockStatement | StaticBlock,
    isRoot = false,
  ) {
    const scope = functionScopeStack[functionScopeStack.length - 1]
    walk(scopeNode, {
      enter(node: Node, parent: Node | null) {
        if (
          parent &&
          parent.type.startsWith('TS') &&
          !TS_NODE_TYPES.includes(parent.type)
        ) {
          return this.skip()
        }

        if (
          isFunctionType(node) ||
          node.type === 'ClassDeclaration' ||
          node.type === 'ClassExpression'
        ) {
          return this.skip()
        }

        if (node.type === 'VariableDeclaration' && node.kind === 'var') {
          walkVariableDeclaration(node, isRoot && parent === scopeNode, scope)
        }
      },
    })
  }

  function rewriteId(id: Identifier, parent: Node, parentStack: Node[]) {
    if (currentModelOption) {
      const isDefault =
        (currentModelOption.type === 'ObjectProperty' ||
          currentModelOption.type === 'ObjectMethod') &&
        resolveObjectKey(
          currentModelOption.key,
          currentModelOption.computed,
        ) === 'default'
      ctx.error(
        `\`${DEFINE_MODEL}()\` prop options cannot reference destructured props ` +
          `because they are hoisted outside of the setup() function.` +
          (isDefault
            ? ` Use the props argument of the default factory instead, ` +
              `e.g. default: props => props${genPropsAccessExp(
                propsLocalToPublicMap[id.name],
              ).slice(`__props`.length)}`
            : ``),
        id,
      )
    }

    if (
      (parent.type === 'AssignmentExpression' && id === parent.left) ||
      parent.type === 'UpdateExpression'
    ) {
      ctx.error(`Cannot assign to destructured props as they are readonly.`, id)
    }

    if (isStaticProperty(parent) && parent.shorthand) {
      // let binding used in a property shorthand
      // skip for destructure patterns
      if (
        !(parent as any).inPattern ||
        isInDestructureAssignment(parent, parentStack)
      ) {
        // { prop } -> { prop: __props.prop }
        ctx.s.appendLeft(
          id.end! + ctx.startOffset!,
          `: ${genPropsAccessExp(propsLocalToPublicMap[id.name])}`,
        )
      }
    } else {
      // x --> __props.x
      ctx.s.overwrite(
        id.start! + ctx.startOffset!,
        id.end! + ctx.startOffset!,
        genPropsAccessExp(propsLocalToPublicMap[id.name]),
      )
    }
  }

  function checkUsage(node: Node, method: string, alias = method) {
    if (isCallOf(node, alias)) {
      const arg = unwrapTSNode(node.arguments[0])
      if (arg.type === 'Identifier' && currentScope[arg.name]) {
        ctx.error(
          `"${arg.name}" is a destructured prop and should not be passed directly to ${method}(). ` +
            `Pass a getter () => ${arg.name} instead.`,
          arg,
        )
      }
    }
  }

  // check root scope first
  const ast = ctx.scriptSetupAst!
  walkFunctionScopeVarDeclarations(ast, true)
  walkScope(ast, true)
  walk(ast, {
    enter(node: Node, parent: Node | null) {
      parent && parentStack.push(parent)

      // skip type nodes
      if (
        parent &&
        parent.type.startsWith('TS') &&
        !TS_NODE_TYPES.includes(parent.type)
      ) {
        return this.skip()
      }

      if (modelOptionNodes.has(node)) {
        currentModelOption = node
      }

      // Class decorators use the outer scope, unlike the superclass and body.
      if (
        parent &&
        parent.type === 'ClassExpression' &&
        parent.id &&
        (node === parent.superClass || node === parent.body)
      ) {
        pushScope()
        registerLocalBinding(parent.id)
      }

      checkUsage(node, 'watch', vueImportAliases.watch)
      checkUsage(node, 'toRef', vueImportAliases.toRef)

      // function scopes
      if (isFunctionType(node)) {
        pushScope(true)
        if (node.type === 'FunctionExpression' && node.id) {
          registerLocalBinding(node.id)
        }
        walkFunctionParams(node, registerLocalBinding)
        if (node.body.type === 'BlockStatement') {
          walkFunctionScopeVarDeclarations(node.body)
          walkScope(node.body)
        }
        return
      }

      // Class static blocks have their own var scope.
      if (node.type === 'StaticBlock') {
        pushScope(true)
        walkFunctionScopeVarDeclarations(node)
        walkScope(node)
        return
      }

      // catch param
      if (node.type === 'CatchClause') {
        pushScope()
        if (node.param) {
          for (const id of extractIdentifiers(node.param)) {
            registerLocalBinding(id)
          }
        }
        return
      }

      // for loops: loop variable should be scoped to the loop
      if (
        node.type === 'ForOfStatement' ||
        node.type === 'ForInStatement' ||
        node.type === 'ForStatement'
      ) {
        pushScope()
        const varDecl = node.type === 'ForStatement' ? node.init : node.left
        if (varDecl && varDecl.type === 'VariableDeclaration') {
          walkVariableDeclaration(varDecl)
        }
        if (node.body.type === 'BlockStatement') {
          walkScope(node.body)
        }
        return
      }

      // non-function block scopes
      if (node.type === 'BlockStatement' && !isFunctionType(parent!)) {
        pushScope()
        walkScope(node)
        return
      }

      if (node.type === 'Identifier') {
        if (
          isReferencedIdentifier(node, parent!, parentStack) &&
          !excludedIds.has(node) &&
          !defaultSubtreeNodes.has(node)
        ) {
          if (currentScope[node.name]) {
            rewriteId(node, parent!, parentStack)
          }
        }
      }
    },
    leave(node: Node, parent: Node | null) {
      parent && parentStack.pop()
      if (node === currentModelOption) {
        currentModelOption = null
      }
      if (isFunctionType(node) || node.type === 'StaticBlock') {
        popScope(true)
      } else if (node.type === 'BlockStatement' && !isFunctionType(parent!)) {
        popScope()
      } else if (
        node.type === 'CatchClause' ||
        node.type === 'SwitchStatement' ||
        node.type === 'ForOfStatement' ||
        node.type === 'ForInStatement' ||
        node.type === 'ForStatement'
      ) {
        popScope()
      }
      if (
        parent &&
        parent.type === 'ClassExpression' &&
        parent.id &&
        (node === parent.superClass || node === parent.body)
      ) {
        popScope()
      }
      // Case bindings do not apply to the switch discriminant.
      if (
        parent &&
        parent.type === 'SwitchStatement' &&
        node === parent.discriminant
      ) {
        pushScope()
        for (const switchCase of parent.cases) {
          walkScope(switchCase)
        }
      }
    },
  })
}
