/** Source literals for a generated API route belong in its resource client. */
import { readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { fileURLToPath, URL } from 'node:url'

const DYNAMIC = '\u0000'

const segments = (path) => path.replace(/\/+$/, '').split('/').slice(1)
const parameters = /^(?::[\w-]+|\{[^/{}]+\})$/

/** A route's static segments (null for a parameter) and how many are static. */
function routeShape(path) {
  const parts = segments(path).map((segment) => (parameters.test(segment) ? null : segment))
  return { parts, specificity: parts.filter((part) => part !== null).length }
}

/** The most specific generated routes with a client that a statically known request path matches. */
function matchRoutes(value, routes, apiBase) {
  // An interpolated API origin followed by a static path has the same shape as that path.
  if (value.startsWith(DYNAMIC + '/')) value = value.slice(1)
  if (!value.startsWith('/') || value.startsWith('//')) {
    if (!apiBase.startsWith('http') || !value.startsWith(apiBase + '/')) return []
    value = value.slice(apiBase.length)
  }
  const path = value.split(/[?#]/, 1)[0]
  const prefix = apiBase.startsWith('/') ? apiBase : '/api'
  for (const candidate of [
    path,
    ...(path.startsWith(prefix + '/') ? [path.slice(prefix.length)] : []),
  ]) {
    const parts = segments(candidate)
    const matches = routes.filter(
      (route) =>
        route.parts.length === parts.length &&
        route.parts.every((part, index) =>
          part === null ? parts[index] !== '' : part === parts[index],
        ),
    )
    if (matches.length) {
      const specificity = Math.max(...matches.map((route) => route.specificity))
      return matches.filter((route) => route.specificity === specificity && route.client)
    }
  }
  return []
}

const routerPackage =
  /^(?:@molecule\/app-routing(?:-[\w-]+)?|react-router(?:-dom)?|vue-router|@tanstack\/(?:react-|vue-|solid-)?router|@solidjs\/router|wouter|next\/(?:navigation|router))$/
const routerLocationPackage =
  /^(?:@molecule\/app-(?:routing(?:-[\w-]+)?|react(?:-native)?|vue|solid|svelte|angular)|react-router(?:-dom)?|vue-router|@tanstack\/(?:react-|vue-|solid-)?router|@solidjs\/router|wouter|next\/(?:navigation|router))$/
const locationHooks = new Set(['useLocation'])
const pathnameHooks = new Set(['usePathname'])
const navigationFunctions = new Set([
  'navigate',
  'defineRoute',
  'generatePath',
  'matchPath',
  'matchRoutePattern',
  'resolveLinkPath',
  'routerLinkHref',
  'createHref',
  'isActive',
  'resolvePath',
  'href',
  'redirect',
  'push',
  'replace',
  'useMatch',
  'useResolvedPath',
  'useHref',
])
const routeConfigFunctions = new Set([
  'useRoutes',
  'createBrowserRouter',
  'createMemoryRouter',
  'createHashRouter',
  'createStaticRouter',
  'createRouter',
  'createReactRouter',
  'createHistoryRouter',
  'createVueRouter',
  'matchRoutes',
  'defineRoute',
  'defineRoutes',
  'registerRoutes',
])
const navigationHooks = new Set(['useMoleculeNavigate', 'useNavigate'])
const routerFactories = new Set([
  'getRouter',
  'useMoleculeRouter',
  'useRouter',
  'createBrowserRouter',
  'createMemoryRouter',
  'createHashRouter',
  'createStaticRouter',
  'createRouter',
  'createReactRouter',
  'createHistoryRouter',
  'createVueRouter',
])
const routerMethods = new Set([
  'navigate',
  'push',
  'replace',
  'isActive',
  'createHref',
  'matchPath',
  'generatePath',
  'registerRoutes',
])

const routeObjectKeys = new Set([
  'element',
  'Component',
  'component',
  'components',
  'errorElement',
  'ErrorBoundary',
  'HydrateFallback',
  'hydrateFallbackElement',
  'children',
  'index',
  'exact',
  'caseSensitive',
  'redirect',
  'redirectTo',
  'layout',
  'meta',
  'guard',
  'beforeEnter',
  'requiresAuth',
  'lazy',
  'handle',
  'loader',
  'action',
])

const httpConfigKeys = new Set([
  'method',
  'body',
  'headers',
  'data',
  'credentials',
  'baseURL',
  'withCredentials',
  'responseType',
])

const httpCallNames = new Set([
  'fetch',
  'axios',
  'ky',
  'got',
  'request',
  'httpRequest',
  'apiRequest',
  'apiFetch',
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'del',
])

const httpMethodNames = new Set([
  'get',
  'post',
  'put',
  'patch',
  'delete',
  'del',
  'head',
  'options',
  'request',
  'fetch',
  'send',
])

const httpReceiverNames = /^(?:http|api|client|httpClient|apiClient|axios|ky|got|request|fetcher)$/i

const routeTypeNamePattern = /Route(?:Object|Definition|Config|Record|Entry)?$/
const routePredicateTypePattern =
  /(?:Route|Pathname|Path|Nav(?:igation)?)(?:Predicate|Matcher|Active(?:Fn|Matcher|Predicate)?)$/
const apiPredicateTypePrefix = /(?:^|[^a-z])(?:Api|Http|Request|Req|Endpoint|Fetch|Url)(?=[A-Z]|$)/
const navItemTypePattern =
  /(?:Nav(?:igation)?(?:Item|Link|Entry|Config|Tab)|Route(?:Object|Definition|Config|Record|Entry))$/
const pathnameRouterFactories = new Set([...routerFactories, 'useRouterInstance'])

const wrappers = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
])

const unwrapExpression = (node) => {
  let current = node
  while (wrappers.has(current?.type)) current = current.expression
  return current
}

const propertyName = (node) => (node.computed ? node.property.value : node.property.name)

const propertyKeyName = (prop) => {
  if (!prop || prop.type !== 'Property') return undefined
  if (!prop.computed && prop.key.type === 'Identifier') return prop.key.name
  if (prop.key.type === 'Literal' && typeof prop.key.value === 'string') return prop.key.value
  return undefined
}

const jsxElementName = (name) => {
  if (!name) return undefined
  if (name.type === 'JSXIdentifier') return name.name
  if (name.type === 'JSXMemberExpression') return jsxElementName(name.property)
  return undefined
}

/** Returns whether a literal value starts with an API prefix or absolute HTTP URL. */
function isApiPrefixedValue(value, base) {
  if (!value) return false
  if (
    value.startsWith(DYNAMIC + '/') ||
    value.startsWith('http://') ||
    value.startsWith('https://')
  ) {
    return true
  }
  const prefix = base.startsWith('/') ? base : '/api'
  return value === prefix || value.startsWith(prefix + '/')
}

/** Returns whether an object literal contains HTTP request configuration keys. */
function hasHttpConfigKeys(obj) {
  return obj.properties.some(
    (prop) => prop.type === 'Property' && httpConfigKeys.has(propertyKeyName(prop)),
  )
}

/** Returns whether an object literal contains router route-definition keys. */
function hasRouteObjectKeys(obj) {
  return obj.properties.some(
    (prop) => prop.type === 'Property' && routeObjectKeys.has(propertyKeyName(prop)),
  )
}

/** Returns whether a TypeScript type annotation matches a naming pattern. */
function typeAnnotationMatchesPattern(tsNode, pattern) {
  if (!tsNode) return false
  switch (tsNode.type) {
    case 'TSTypeAnnotation':
      return typeAnnotationMatchesPattern(tsNode.typeAnnotation, pattern)
    case 'TSArrayType':
    case 'TSTypeOperator':
      return typeAnnotationMatchesPattern(tsNode.typeAnnotation ?? tsNode.elementType, pattern)
    case 'TSTypeReference': {
      const name =
        tsNode.typeName?.type === 'Identifier'
          ? tsNode.typeName.name
          : tsNode.typeName?.type === 'TSQualifiedName'
            ? tsNode.typeName.right?.name
            : undefined
      if (name && pattern.test(name)) return true
      const typeArgs = tsNode.typeArguments?.params ?? tsNode.typeParameters?.params ?? []
      return typeArgs.some((param) => typeAnnotationMatchesPattern(param, pattern))
    }
    case 'TSUnionType':
    case 'TSIntersectionType':
      return tsNode.types.some((member) => typeAnnotationMatchesPattern(member, pattern))
    default:
      return false
  }
}

/** Returns whether a TypeScript type annotation references a route type. */
function typeAnnotationMentionsRoute(tsNode) {
  return typeAnnotationMatchesPattern(tsNode, routeTypeNamePattern)
}

/** Returns whether a TypeScript type annotation names a typed route or navigation active predicate. */
function typeAnnotationIsRoutePredicate(tsNode) {
  if (!tsNode) return false
  switch (tsNode.type) {
    case 'TSTypeAnnotation':
    case 'TSTypeOperator':
      return typeAnnotationIsRoutePredicate(tsNode.typeAnnotation)
    case 'TSIndexedAccessType': {
      const indexType = tsNode.indexType
      const key =
        indexType?.type === 'TSLiteralType' && indexType.literal?.type === 'Literal'
          ? indexType.literal.value
          : undefined
      return (
        key === 'isActive' && typeAnnotationMatchesPattern(tsNode.objectType, navItemTypePattern)
      )
    }
    case 'TSUnionType':
    case 'TSIntersectionType':
      return tsNode.types.some((member) => typeAnnotationIsRoutePredicate(member))
    case 'TSTypeReference': {
      const name =
        tsNode.typeName?.type === 'Identifier'
          ? tsNode.typeName.name
          : tsNode.typeName?.type === 'TSQualifiedName'
            ? tsNode.typeName.right?.name
            : undefined
      if (name && apiPredicateTypePrefix.test(name)) return false
      return typeAnnotationMatchesPattern(tsNode, routePredicateTypePattern)
    }
    default:
      return typeAnnotationMatchesPattern(tsNode, routePredicateTypePattern)
  }
}

/** Returns whether a call expression targets an HTTP client or verb method. */
function isHttpCall(callExpr) {
  if (callExpr?.type !== 'CallExpression') return false
  let callee = callExpr.callee
  while (wrappers.has(callee?.type)) callee = callee.expression
  if (callee?.type === 'Identifier') return httpCallNames.has(callee.name)
  if (callee?.type === 'MemberExpression') {
    const method = propertyName(callee)
    if (httpMethodNames.has(method)) return true
    let obj = callee.object
    while (wrappers.has(obj?.type)) obj = obj.expression
    if (obj?.type === 'Identifier' && httpReceiverNames.test(obj.name)) return true
    if (
      obj?.type === 'CallExpression' &&
      obj.callee?.type === 'Identifier' &&
      /^(?:get|use)(?:Http|Api)?Client$/i.test(obj.callee.name)
    ) {
      return true
    }
  }
  return false
}

/** Extracts the browser global property name (e.g. `location`, `history`) from a receiver. */
function browserGlobalName(node) {
  let receiver = node
  while (wrappers.has(receiver?.type)) receiver = receiver.expression
  if (receiver?.type === 'Identifier') return receiver.name
  if (
    receiver?.type === 'MemberExpression' &&
    receiver.object?.type === 'Identifier' &&
    (receiver.object.name === 'window' || receiver.object.name === 'globalThis')
  ) {
    return propertyName(receiver)
  }
  return undefined
}

/** Returns whether a call expression invokes a browser navigation API with `argNode`. */
function isBrowserNavigationCall(callExpr, argNode) {
  if (callExpr?.type !== 'CallExpression') return false
  let callee = callExpr.callee
  while (wrappers.has(callee?.type)) callee = callee.expression
  if (callee?.type !== 'MemberExpression') return false
  const method = propertyName(callee)
  const receiverName = browserGlobalName(callee.object)
  if (receiverName === 'location' && (method === 'assign' || method === 'replace')) {
    return callExpr.arguments[0] === argNode
  }
  if (receiverName === 'history' && (method === 'pushState' || method === 'replaceState')) {
    return callExpr.arguments[2] === argNode
  }
  return false
}

/** Returns whether an assignment writes directly to `location.href` or `location.pathname`. */
function isBrowserLocationAssignment(assignExpr, rhsNode) {
  if (assignExpr?.type !== 'AssignmentExpression' || assignExpr.right !== rhsNode) return false
  const left = assignExpr.left
  if (left?.type !== 'MemberExpression') return false
  const prop = propertyName(left)
  if (prop !== 'href' && prop !== 'pathname') return false
  return browserGlobalName(left.object) === 'location'
}

/**
 * A test for whether a source literal is a navigation target (a link, a navigate call, a route
 * definition, a navigation-only helper, or a `const` read only in those places) rather than an
 * API request.
 */
function navigationTargets(source, base) {
  /** The variable an identifier resolves to in its scope chain. */
  function binding(node) {
    if (node?.type !== 'Identifier') return undefined
    let scope = source.getScope(node)
    while (scope) {
      const variable = scope.set.get(node.name)
      if (variable) return variable
      scope = scope.upper
    }
  }

  /** The navigation API (`navigate`, `router`, route-config factory, or routing namespace) a node evaluates to. */
  function origin(node, seen = new Set()) {
    if (!node || seen.has(node)) return undefined
    seen.add(node)
    if (wrappers.has(node.type)) return origin(node.expression, seen)
    if (node.type === 'CallExpression') {
      const factory = origin(node.callee, seen)
      if (navigationHooks.has(factory)) return 'navigate'
      if (routerFactories.has(factory)) return 'router'
    }
    if (node.type === 'MemberExpression') {
      const receiver = origin(node.object, seen)
      const name = propertyName(node)
      if (receiver === 'routing namespace' || (receiver === 'router' && routerMethods.has(name)))
        return name
    }
    const variable = binding(node)
    const [definition] = variable?.defs ?? []
    if (
      definition?.type === 'ImportBinding' &&
      routerPackage.test(definition.parent.source.value)
    ) {
      if (definition.node.type === 'ImportNamespaceSpecifier') return 'routing namespace'
      return definition.node.imported?.name
    }
    if (definition?.type === 'Variable' && definition.parent.kind === 'const') {
      const { id, init } = definition.node
      const initOrigin = origin(init, seen)
      if (id.type === 'Identifier') return initOrigin
      const property = definition.name.parent
      if (id.type === 'ObjectPattern' && initOrigin === 'router' && property.type === 'Property') {
        const key = property.computed ? property.key.value : property.key.name
        if (property.value === definition.name && routerMethods.has(key)) return key
      }
    }
  }

  /** Unwraps transparent wrapper, ternary, and fallback expressions around a value node. */
  function unwrapValue(node) {
    let current = node
    let parent = current.parent
    while (
      parent &&
      ((parent.expression === current &&
        (wrappers.has(parent.type) || parent.type === 'JSXExpressionContainer')) ||
        (parent.type === 'ConditionalExpression' && parent.test !== current) ||
        (parent.type === 'LogicalExpression' &&
          (parent.operator === '??' || parent.operator === '||' || parent.right === current)))
    ) {
      current = parent
      parent = current.parent
    }
    return { current, parent }
  }

  /** Resolves the enclosing named function or const arrow that returns `expr`. */
  function enclosingNamedFunction(expr) {
    const parent = expr.parent
    let fn = null
    if (parent?.type === 'ReturnStatement' && parent.argument === expr) {
      let cursor = parent.parent
      while (
        cursor &&
        cursor.type !== 'FunctionDeclaration' &&
        cursor.type !== 'FunctionExpression' &&
        cursor.type !== 'ArrowFunctionExpression'
      ) {
        cursor = cursor.parent
      }
      fn = cursor
    } else if (parent?.type === 'ArrowFunctionExpression' && parent.body === expr) {
      fn = parent
    }
    if (!fn) return null
    if (fn.type === 'FunctionDeclaration' && fn.id) {
      return {
        fn,
        id: fn.id,
        isExported:
          fn.parent?.type === 'ExportNamedDeclaration' ||
          fn.parent?.type === 'ExportDefaultDeclaration',
      }
    }
    if (
      fn.parent?.type === 'VariableDeclarator' &&
      fn.parent.init === fn &&
      fn.parent.id.type === 'Identifier' &&
      fn.parent.parent?.kind === 'const'
    ) {
      return {
        fn,
        id: fn.parent.id,
        isExported: fn.parent.parent.parent?.type === 'ExportNamedDeclaration',
      }
    }
    return null
  }

  /** Resolves a local in-file function node for a callee identifier, if any. */
  function resolveLocalFunction(calleeNode) {
    const target = unwrapExpression(calleeNode)
    if (target?.type !== 'Identifier') return null
    const variable = binding(target)
    if (!variable || variable.defs.length !== 1) return null
    const [def] = variable.defs
    if (def?.type === 'FunctionName' && def.node?.type === 'FunctionDeclaration') {
      return def.node
    }
    if (def?.type === 'Variable' && def.node?.init) {
      const init = unwrapExpression(def.node.init)
      if (init?.type === 'ArrowFunctionExpression' || init?.type === 'FunctionExpression') {
        return init
      }
    }
    return null
  }

  /** Returns whether a binding pattern exposes `targetPropName` to any non-navigational use. */
  function patternHasNonNavigationPropertyUse(pattern, targetPropName, seen) {
    if (!pattern || seen.has(pattern)) return false
    seen.add(pattern)
    if (pattern.type === 'AssignmentPattern') {
      return patternHasNonNavigationPropertyUse(pattern.left, targetPropName, seen)
    }
    if (pattern.type === 'Identifier') {
      const reads = binding(pattern)?.references.filter((r) => r.isRead()) ?? []
      return reads.some(({ identifier }) =>
        referenceFlowsToHttpSink(identifier, targetPropName, seen),
      )
    }
    if (pattern.type === 'ArrayPattern') {
      for (const el of pattern.elements) {
        if (!el) continue
        const inner = el.type === 'RestElement' ? el.argument : el
        if (patternHasNonNavigationPropertyUse(inner, targetPropName, seen)) return true
      }
      return false
    }
    if (pattern.type === 'ObjectPattern') {
      let matchedProp = false
      for (const prop of pattern.properties) {
        if (prop.type === 'Property') {
          const key = propertyKeyName(prop)
          if (!targetPropName || key === targetPropName) {
            matchedProp = true
            let val = prop.value
            if (val.type === 'AssignmentPattern') val = val.left
            if (val.type === 'Identifier') {
              const reads = binding(val)?.references.filter((r) => r.isRead()) ?? []
              if (
                reads.some(
                  ({ identifier }) => !isNavigationOnlyValue(identifier, false, new Set(seen)),
                )
              ) {
                return true
              }
            } else {
              return true
            }
          }
        } else if (prop.type === 'RestElement' && !matchedProp) {
          if (patternHasNonNavigationPropertyUse(prop.argument, targetPropName, seen)) {
            return true
          }
        }
      }
      return false
    }
    return false
  }

  /** Returns whether any reachable use of a value or object property is non-navigational. */
  function referenceFlowsToHttpSink(refNode, targetPropName, seen) {
    if (!refNode || seen.has(refNode)) return false
    seen.add(refNode)
    let current = refNode
    let parent = current.parent
    while (
      parent &&
      ((parent.expression === current &&
        (wrappers.has(parent.type) || parent.type === 'JSXExpressionContainer')) ||
        (parent.type === 'ConditionalExpression' && parent.test !== current) ||
        (parent.type === 'LogicalExpression' &&
          (parent.operator === '??' || parent.operator === '||' || parent.right === current)) ||
        (parent.type === 'ArrayExpression' && parent.elements.includes(current)))
    ) {
      current = parent
      parent = current.parent
    }
    if (!parent) return false

    // Spread into another array or object literal (e.g. `axios({ ...o })` or `const copy = { ...o }`).
    if (parent.type === 'SpreadElement' && parent.argument === current) {
      const spreadParent = parent.parent
      if (spreadParent?.type === 'ArrayExpression') {
        return referenceFlowsToHttpSink(spreadParent, targetPropName, seen)
      }
      if (spreadParent?.type === 'ObjectExpression') {
        const spreadIdx = spreadParent.properties.indexOf(parent)
        const overriddenLater =
          Boolean(targetPropName) &&
          spreadParent.properties
            .slice(spreadIdx + 1)
            .some((p) => p.type === 'Property' && propertyKeyName(p) === targetPropName)
        if (!overriddenLater) {
          if (hasHttpConfigKeys(spreadParent)) return true
          return referenceFlowsToHttpSink(spreadParent, targetPropName, seen)
        }
      }
      return false
    }

    // Reading the path/to/href property off the object (e.g. `item.href`, `o.to`, `route.path`).
    if (parent.type === 'MemberExpression' && parent.object === current) {
      if (!targetPropName || propertyName(parent) === targetPropName) {
        return !isNavigationOnlyValue(parent, false, new Set(seen))
      }
      // Collection iteration such as `items.forEach((item) => fetch(item.href))` or `items.map(({ href }) => ...)`.
      if (
        parent.parent?.type === 'CallExpression' &&
        parent.parent.callee === parent &&
        ['map', 'forEach', 'flatMap', 'filter', 'find', 'some', 'every', 'reduce'].includes(
          propertyName(parent),
        )
      ) {
        const methodName = propertyName(parent)
        const callback = parent.parent.arguments[0]
        if (
          callback &&
          (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression')
        ) {
          const param = callback.params[methodName === 'reduce' ? 1 : 0]
          if (param && patternHasNonNavigationPropertyUse(param, targetPropName, seen)) {
            return true
          }
        }
        if (['filter', 'find'].includes(methodName)) {
          return referenceFlowsToHttpSink(parent.parent, targetPropName, seen)
        }
        return false
      }
      if (parent.computed) {
        return referenceFlowsToHttpSink(parent, targetPropName, seen)
      }
      return false
    }

    if (parent.type === 'CallExpression' && parent.arguments.includes(current)) {
      if (isHttpCall(parent)) return true
      const localFn = resolveLocalFunction(parent.callee)
      if (localFn) {
        for (let i = 0; i < parent.arguments.length; i++) {
          if (parent.arguments[i] !== current) continue
          const param = localFn.params[i]
          if (param && patternHasNonNavigationPropertyUse(param, targetPropName, seen)) {
            return true
          }
        }
      }
      return false
    }

    if (parent.type === 'VariableDeclarator' && parent.init === current) {
      return patternHasNonNavigationPropertyUse(parent.id, targetPropName, seen)
    }

    if (parent.type === 'ForOfStatement' && parent.right === current) {
      const leftPattern =
        parent.left.type === 'VariableDeclaration' ? parent.left.declarations[0]?.id : parent.left
      return patternHasNonNavigationPropertyUse(leftPattern, targetPropName, seen)
    }

    if (parent.type === 'AssignmentExpression' && parent.right === current) {
      if (
        parent.left.type === 'Identifier' ||
        parent.left.type === 'ObjectPattern' ||
        parent.left.type === 'ArrayPattern'
      ) {
        return patternHasNonNavigationPropertyUse(parent.left, targetPropName, seen)
      }
      return true
    }

    if (
      parent.type === 'Property' &&
      parent.value === current &&
      parent.parent?.type === 'ObjectExpression' &&
      hasHttpConfigKeys(parent.parent)
    ) {
      return true
    }

    const helper = enclosingNamedFunction(current)
    if (helper) {
      const reads = binding(helper.id)?.references.filter((r) => r.isRead()) ?? []
      return reads.some(({ identifier }) => {
        const call = identifier.parent
        return (
          call?.type === 'CallExpression' &&
          call.callee === identifier &&
          referenceFlowsToHttpSink(call, targetPropName, seen)
        )
      })
    }

    return false
  }

  /** Returns whether a node flows into a router route-table configuration sink. */
  function flowsToRouteConfig(node, seen = new Set()) {
    if (!node || seen.has(node)) return false
    seen.add(node)
    let current = node
    let parent = current.parent
    while (
      parent &&
      ((parent.expression === current &&
        (wrappers.has(parent.type) || parent.type === 'JSXExpressionContainer')) ||
        (parent.type === 'ConditionalExpression' && parent.test !== current) ||
        (parent.type === 'LogicalExpression' &&
          (parent.operator === '??' || parent.operator === '||' || parent.right === current)) ||
        (parent.type === 'ArrayExpression' && parent.elements.includes(current)) ||
        (parent.type === 'SpreadElement' && parent.argument === current))
    ) {
      current = parent
      parent = current.parent
    }
    if (!parent) return false

    if (parent.type === 'Property' && parent.value === current) {
      const key = propertyKeyName(parent)
      if ((key === 'children' || key === 'routes') && parent.parent?.type === 'ObjectExpression') {
        if (key === 'children' && hasRouteObjectKeys(parent.parent)) return true
        return flowsToRouteConfig(parent.parent, seen)
      }
    }

    if (parent.type === 'CallExpression' && parent.arguments.includes(current)) {
      const name = origin(parent.callee)
      if (routeConfigFunctions.has(name)) return true
      if (
        parent.callee.type === 'MemberExpression' &&
        parent.callee.object?.type === 'Identifier' &&
        parent.callee.object.name === 'Object' &&
        propertyName(parent.callee) === 'freeze'
      ) {
        return flowsToRouteConfig(parent, seen)
      }
    }

    if (parent.type === 'JSXAttribute' && parent.name?.name === 'routes') {
      return true
    }

    if (
      parent.type === 'VariableDeclarator' &&
      parent.init === current &&
      parent.id.type === 'Identifier'
    ) {
      if (typeAnnotationMentionsRoute(parent.id.typeAnnotation)) return true
      const reads = binding(parent.id)?.references.filter((r) => r.isRead()) ?? []
      return reads.some(({ identifier }) => flowsToRouteConfig(identifier, seen))
    }

    return false
  }

  /** Returns whether an object expression is a proven router route definition. */
  function isProvenRouteObject(obj, apiPrefixed) {
    if (apiPrefixed || hasHttpConfigKeys(obj)) return false
    if (referenceFlowsToHttpSink(obj, 'path', new Set())) return false
    if (hasRouteObjectKeys(obj)) return true
    if (
      (obj.parent?.type === 'TSAsExpression' || obj.parent?.type === 'TSSatisfiesExpression') &&
      typeAnnotationMentionsRoute(obj.parent.typeAnnotation)
    ) {
      return true
    }
    return flowsToRouteConfig(obj)
  }

  /** Returns whether an object property (`path`, `to`, `href`, `pathname`) is navigation-only. */
  function isNavigationObjectProperty(prop, apiPrefixed, seen) {
    const obj = prop.parent
    if (obj?.type !== 'ObjectExpression') return false
    const key = propertyKeyName(prop)
    if (key === 'pathname') {
      return isNavigationOnlyValue(obj, apiPrefixed, seen)
    }
    if (key === 'path') {
      return isProvenRouteObject(obj, apiPrefixed)
    }
    if (key === 'to' || key === 'href') {
      if (apiPrefixed || hasHttpConfigKeys(obj)) return false
      return !referenceFlowsToHttpSink(obj, key, new Set())
    }
    return false
  }

  /** Returns whether `ident` resolves to an unshadowed global of `name`. */
  function isUnshadowedGlobal(ident, name) {
    if (ident?.type !== 'Identifier' || ident.name !== name) return false
    const variable = binding(ident)
    return !variable || variable.defs.length === 0
  }

  /** Resolves router location hook/factory import metadata from a recognized router or framework binding. */
  function locationImportOrigin(rawNode, seen = new Set()) {
    const node = unwrapExpression(rawNode)
    if (!node || seen.has(node)) return null
    seen.add(node)
    if (node.type === 'MemberExpression') {
      const recv = locationImportOrigin(node.object, seen)
      const prop = propertyName(node)
      if (recv?.name === '*' && typeof prop === 'string') {
        return { source: recv.source, name: prop }
      }
      return null
    }
    if (node.type !== 'Identifier') return null
    const variable = binding(node)
    if (!variable || variable.defs.length !== 1) return null
    const [def] = variable.defs
    if (
      def?.type === 'ImportBinding' &&
      routerLocationPackage.test(def.parent?.source?.value ?? '')
    ) {
      const importSource = def.parent.source.value
      if (def.node.type === 'ImportNamespaceSpecifier') return { source: importSource, name: '*' }
      if (def.node.type === 'ImportSpecifier') {
        return { source: importSource, name: def.node.imported?.name ?? def.node.local?.name }
      }
      return null
    }
    if (
      def?.type === 'Variable' &&
      def.parent?.kind === 'const' &&
      def.node.id === def.name &&
      def.node.init
    ) {
      return locationImportOrigin(def.node.init, seen)
    }
    return null
  }

  /** Walks from a destructured identifier up to its `const` VariableDeclarator id, returning access steps. */
  function patternAccessChain(def) {
    const steps = []
    let cursor = def.name
    while (cursor && cursor !== def.node.id) {
      const parent = cursor.parent
      if (!parent) return null
      if (parent.type === 'AssignmentPattern' && parent.left === cursor) {
        if (parent.right?.type !== 'Literal' || typeof parent.right.value !== 'string') return null
        cursor = parent
        continue
      }
      if (parent.type === 'Property' && parent.value === cursor) {
        const key = propertyKeyName(parent)
        if (!key || parent.parent?.type !== 'ObjectPattern') return null
        steps.unshift({ kind: 'prop', key })
        cursor = parent.parent
        continue
      }
      if (parent.type === 'ArrayPattern') {
        const index = parent.elements.indexOf(cursor)
        if (index < 0) return null
        steps.unshift({ kind: 'index', index })
        cursor = parent
        continue
      }
      return null
    }
    return cursor === def.node.id ? steps : null
  }

  /** Advances a classified navigation value kind through one property or tuple index access. */
  function stepNavigationKind(kind, step) {
    if (!kind) return null
    if (step.kind === 'prop') {
      const key = step.key
      if (kind === 'window' && key === 'location') return 'location'
      if (kind === 'location' && key === 'pathname') return 'pathname'
      if (kind === 'vue-route' && (key === 'path' || key === 'fullPath')) return 'pathname'
      if (kind === 'next-router' && (key === 'pathname' || key === 'asPath')) return 'pathname'
      if (kind === 'router' && key === 'location') return 'location'
      if (kind === 'router' && key === 'state') return 'router-state'
      if (kind === 'router-state' && key === 'location') return 'location'
      if (kind === 'wouter-tuple' && key === '0') return 'pathname'
      return null
    }
    if (step.kind === 'index') {
      if (kind === 'wouter-tuple' && step.index === 0) return 'pathname'
      return null
    }
    return null
  }

  /** Returns whether `node` sits inside a navigation item or route-typed context. */
  function hasNavItemTypeContext(node) {
    let current = node
    let parent = current?.parent
    while (parent) {
      if (
        (parent.type === 'TSAsExpression' || parent.type === 'TSSatisfiesExpression') &&
        parent.expression === current &&
        typeAnnotationMatchesPattern(parent.typeAnnotation, navItemTypePattern)
      ) {
        return true
      }
      if (
        parent.type === 'VariableDeclarator' &&
        parent.init === current &&
        parent.id?.type === 'Identifier' &&
        typeAnnotationMatchesPattern(parent.id.typeAnnotation, navItemTypePattern)
      ) {
        return true
      }
      if (parent.type === 'ReturnStatement' && parent.argument === current) {
        let cursor = parent.parent
        while (
          cursor &&
          cursor.type !== 'FunctionDeclaration' &&
          cursor.type !== 'FunctionExpression' &&
          cursor.type !== 'ArrowFunctionExpression'
        ) {
          cursor = cursor.parent
        }
        if (
          cursor?.returnType &&
          typeAnnotationMatchesPattern(cursor.returnType, navItemTypePattern)
        ) {
          return true
        }
      }
      if (
        (parent.type === 'ArrayExpression' && parent.elements.includes(current)) ||
        (parent.type === 'Property' &&
          parent.value === current &&
          ['items', 'links', 'routes', 'children', 'userMenuActions', 'navItems'].includes(
            propertyKeyName(parent),
          )) ||
        (wrappers.has(parent.type) && parent.expression === current) ||
        (parent.type === 'ObjectExpression' && parent.properties.includes(current))
      ) {
        current = parent
        parent = current.parent
        continue
      }
      break
    }
    return false
  }

  /** Returns whether an object expression is a proven navigation item or route owner for `isActive`. */
  function isNavigationActiveOwnerObject(obj) {
    if (obj?.type !== 'ObjectExpression') return false
    if (hasHttpConfigKeys(obj)) return false
    const linkProp = obj.properties.find(
      (prop) =>
        prop.type === 'Property' &&
        (propertyKeyName(prop) === 'to' || propertyKeyName(prop) === 'href'),
    )
    if (linkProp) {
      return !referenceFlowsToHttpSink(obj, propertyKeyName(linkProp), new Set())
    }
    if (isProvenRouteObject(obj, false)) return true
    return hasNavItemTypeContext(obj)
  }

  /**
   * Returns whether any reachable in-file call to `idNode` (following aliases and `isActive`
   * object properties) passes an argument at `paramIndex` that is not a proven navigation pathname.
   */
  function callableHasContradictoryCall(idNode, paramIndex, seen, navSeen) {
    const variable = binding(idNode)
    if (!variable || seen.has(variable)) return false
    seen.add(variable)
    const reads = variable.references.filter((r) => r.isRead())
    for (const { identifier } of reads) {
      let current = identifier
      let parent = current.parent
      while (parent && wrappers.has(parent.type) && parent.expression === current) {
        current = parent
        parent = current.parent
      }
      if (parent?.type === 'CallExpression' && parent.callee === current) {
        const arg = parent.arguments[paramIndex]
        if (!arg || arg.type === 'SpreadElement') return true
        if (classifyNavigationValue(arg, new Set(navSeen)) !== 'pathname') return true
        continue
      }
      if (
        parent?.type === 'VariableDeclarator' &&
        parent.init === current &&
        parent.id?.type === 'Identifier'
      ) {
        if (callableHasContradictoryCall(parent.id, paramIndex, seen, navSeen)) return true
        continue
      }
      if (
        parent?.type === 'Property' &&
        parent.value === current &&
        propertyKeyName(parent) === 'isActive' &&
        parent.parent?.type === 'ObjectExpression'
      ) {
        if (
          objectPropertyCallableHasContradictoryCall(
            parent.parent,
            'isActive',
            paramIndex,
            new Set(),
            navSeen,
          )
        ) {
          return true
        }
      }
    }
    return false
  }

  /**
   * Returns whether a binding pattern exposes a callback property (`isActive`) to any
   * in-file call with a non-proven pathname argument.
   */
  function patternCallableHasContradictoryCall(pattern, propName, paramIndex, seen, navSeen) {
    if (!pattern || seen.has(pattern)) return false
    seen.add(pattern)
    if (pattern.type === 'AssignmentPattern') {
      return patternCallableHasContradictoryCall(pattern.left, propName, paramIndex, seen, navSeen)
    }
    if (pattern.type === 'Identifier') {
      const reads = binding(pattern)?.references.filter((r) => r.isRead()) ?? []
      return reads.some(({ identifier }) =>
        objectPropertyCallableHasContradictoryCall(identifier, propName, paramIndex, seen, navSeen),
      )
    }
    if (pattern.type === 'ArrayPattern') {
      for (const el of pattern.elements) {
        if (!el) continue
        const inner = el.type === 'RestElement' ? el.argument : el
        if (patternCallableHasContradictoryCall(inner, propName, paramIndex, seen, navSeen)) {
          return true
        }
      }
      return false
    }
    if (pattern.type === 'ObjectPattern') {
      let matched = false
      for (const prop of pattern.properties) {
        if (prop.type === 'Property' && propertyKeyName(prop) === propName) {
          matched = true
          let val = prop.value
          if (val.type === 'AssignmentPattern') val = val.left
          if (
            val.type === 'Identifier' &&
            callableHasContradictoryCall(val, paramIndex, new Set(), navSeen)
          ) {
            return true
          }
        } else if (prop.type === 'RestElement' && !matched) {
          if (
            patternCallableHasContradictoryCall(prop.argument, propName, paramIndex, seen, navSeen)
          ) {
            return true
          }
        }
      }
    }
    return false
  }

  /**
   * Returns whether a callback property (`isActive`) on `refNode` is ever invoked in-file
   * with an argument at `paramIndex` that is not a proven navigation pathname.
   */
  function objectPropertyCallableHasContradictoryCall(
    refNode,
    propName,
    paramIndex,
    seen,
    navSeen,
  ) {
    if (!refNode || seen.has(refNode)) return false
    seen.add(refNode)
    let current = refNode
    let parent = current.parent
    while (
      parent &&
      ((parent.expression === current &&
        (wrappers.has(parent.type) || parent.type === 'JSXExpressionContainer')) ||
        (parent.type === 'ConditionalExpression' && parent.test !== current) ||
        (parent.type === 'LogicalExpression' &&
          (parent.operator === '??' || parent.operator === '||' || parent.right === current)) ||
        (parent.type === 'ArrayExpression' && parent.elements.includes(current)) ||
        (parent.type === 'SpreadElement' && parent.argument === current))
    ) {
      current = parent
      parent = current.parent
    }
    if (!parent) return false

    if (parent.type === 'ObjectExpression') {
      return objectPropertyCallableHasContradictoryCall(parent, propName, paramIndex, seen, navSeen)
    }

    if (parent.type === 'MemberExpression' && parent.object === current) {
      if (propertyName(parent) === propName) {
        let callCur = parent
        let callParent = callCur.parent
        while (callParent && wrappers.has(callParent.type) && callParent.expression === callCur) {
          callCur = callParent
          callParent = callCur.parent
        }
        if (callParent?.type === 'CallExpression' && callParent.callee === callCur) {
          const arg = callParent.arguments[paramIndex]
          if (!arg || arg.type === 'SpreadElement') return true
          return classifyNavigationValue(arg, new Set(navSeen)) !== 'pathname'
        }
        if (
          callParent?.type === 'VariableDeclarator' &&
          callParent.init === callCur &&
          callParent.id?.type === 'Identifier'
        ) {
          return callableHasContradictoryCall(callParent.id, paramIndex, new Set(), navSeen)
        }
        return false
      }
      if (
        parent.parent?.type === 'CallExpression' &&
        parent.parent.callee === parent &&
        ['map', 'forEach', 'flatMap', 'filter', 'find', 'some', 'every', 'reduce'].includes(
          propertyName(parent),
        )
      ) {
        const callback = parent.parent.arguments[0]
        if (
          callback &&
          (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression')
        ) {
          const param = callback.params[propertyName(parent) === 'reduce' ? 1 : 0]
          if (
            param &&
            patternCallableHasContradictoryCall(param, propName, paramIndex, seen, navSeen)
          ) {
            return true
          }
        }
      }
      if (parent.computed) {
        return objectPropertyCallableHasContradictoryCall(
          parent,
          propName,
          paramIndex,
          seen,
          navSeen,
        )
      }
      return false
    }

    if (parent.type === 'VariableDeclarator' && parent.init === current) {
      return patternCallableHasContradictoryCall(parent.id, propName, paramIndex, seen, navSeen)
    }

    if (parent.type === 'ForOfStatement' && parent.right === current) {
      const leftPattern =
        parent.left.type === 'VariableDeclaration' ? parent.left.declarations[0]?.id : parent.left
      return patternCallableHasContradictoryCall(leftPattern, propName, paramIndex, seen, navSeen)
    }

    if (parent.type === 'CallExpression' && parent.arguments.includes(current)) {
      const localFn = resolveLocalFunction(parent.callee)
      if (localFn) {
        for (let i = 0; i < parent.arguments.length; i++) {
          if (parent.arguments[i] !== current) continue
          const param = localFn.params[i]
          if (
            param &&
            patternCallableHasContradictoryCall(param, propName, paramIndex, seen, navSeen)
          ) {
            return true
          }
        }
      }
    }

    const helper = enclosingNamedFunction(current)
    if (helper) {
      const reads = binding(helper.id)?.references.filter((r) => r.isRead()) ?? []
      return reads.some(({ identifier }) => {
        const call = identifier.parent
        return (
          call?.type === 'CallExpression' &&
          call.callee === identifier &&
          objectPropertyCallableHasContradictoryCall(call, propName, paramIndex, seen, navSeen)
        )
      })
    }

    return false
  }

  /** Returns whether `expr` is directly consumed as a navigation `isActive` callback property. */
  function isDirectNavIsActiveSink(expr, navSeen = new Set()) {
    let current = expr
    let parent = current?.parent
    while (parent && wrappers.has(parent.type) && parent.expression === current) {
      current = parent
      parent = current.parent
    }
    if (
      parent?.type === 'Property' &&
      parent.value === current &&
      propertyKeyName(parent) === 'isActive' &&
      isNavigationActiveOwnerObject(parent.parent)
    ) {
      return !objectPropertyCallableHasContradictoryCall(
        parent.parent,
        'isActive',
        0,
        new Set(),
        navSeen,
      )
    }
    if (
      parent?.type === 'JSXExpressionContainer' &&
      parent.expression === current &&
      parent.parent?.type === 'JSXAttribute' &&
      parent.parent.name?.name === 'isActive' &&
      parent.parent.parent?.type === 'JSXOpeningElement'
    ) {
      return parent.parent.parent.attributes.some(
        (attr) =>
          attr.type === 'JSXAttribute' && (attr.name?.name === 'to' || attr.name?.name === 'href'),
      )
    }
    return false
  }

  /** Returns whether a function expression/arrow carries an explicit route/nav predicate type. */
  function hasTypedRoutePredicateAnnotation(fn) {
    let current = fn
    let parent = current?.parent
    while (parent && wrappers.has(parent.type) && parent.expression === current) {
      if (
        (parent.type === 'TSAsExpression' || parent.type === 'TSSatisfiesExpression') &&
        typeAnnotationIsRoutePredicate(parent.typeAnnotation)
      ) {
        return true
      }
      current = parent
      parent = current.parent
    }
    if (
      parent?.type === 'VariableDeclarator' &&
      parent.init === current &&
      parent.id?.type === 'Identifier' &&
      typeAnnotationIsRoutePredicate(parent.id.typeAnnotation)
    ) {
      return true
    }
    return false
  }

  /** Finds the parameter index of `ident` in `fn.params` (supporting string-literal defaults). */
  function findParamIndex(fn, ident) {
    if (!fn?.params) return -1
    for (let i = 0; i < fn.params.length; i++) {
      const param = fn.params[i]
      if (param === ident) return i
      if (
        param?.type === 'AssignmentPattern' &&
        param.left === ident &&
        param.right?.type === 'Literal' &&
        typeof param.right.value === 'string'
      ) {
        return i
      }
    }
    return -1
  }

  /**
   * Follows immutable non-exported helper aliases recursively and verifies every
   * reachable invocation receives a proven navigation pathname at `paramIndex`.
   */
  function allHelperAliasesReceiveProvenPathname(idNode, paramIndex, seen) {
    const variable = binding(idNode)
    if (!variable || seen.has(variable)) return false
    if (variable.references.some((ref) => ref.isWrite() && ref.identifier !== idNode)) {
      return false
    }
    seen.add(variable)
    const reads = variable.references.filter((r) => r.isRead())
    if (reads.length === 0) return false
    return reads.every(({ identifier }) => {
      if (paramIndex === 0 && isDirectNavIsActiveSink(identifier, seen)) return true
      let current = identifier
      let parent = current.parent
      while (parent && wrappers.has(parent.type) && parent.expression === current) {
        current = parent
        parent = current.parent
      }
      if (parent?.type === 'CallExpression' && parent.callee === current) {
        const arg = parent.arguments[paramIndex]
        if (!arg || arg.type === 'SpreadElement') return false
        return classifyNavigationValue(arg, new Set(seen)) === 'pathname'
      }
      if (
        parent?.type === 'VariableDeclarator' &&
        parent.init === current &&
        parent.id?.type === 'Identifier' &&
        parent.parent?.kind === 'const' &&
        parent.parent.parent?.type !== 'ExportNamedDeclaration'
      ) {
        return allHelperAliasesReceiveProvenPathname(parent.id, paramIndex, new Set(seen))
      }
      return false
    })
  }

  /** Returns whether a function parameter has proven navigation-pathname provenance. */
  function isProvenPathnameParam(def, seen) {
    const fn = def.node
    if (!fn || seen.has(fn)) return false
    const paramIndex = findParamIndex(fn, def.name)
    if (paramIndex < 0) return false
    seen.add(fn)

    let fnCursor = fn
    while (
      fnCursor.parent &&
      wrappers.has(fnCursor.parent.type) &&
      fnCursor.parent.expression === fnCursor
    ) {
      fnCursor = fnCursor.parent
    }

    let boundId = null
    let isExportedHelper = false
    if (fn.type === 'FunctionDeclaration' && fn.id) {
      boundId = fn.id
      isExportedHelper =
        fn.parent?.type === 'ExportNamedDeclaration' ||
        fn.parent?.type === 'ExportDefaultDeclaration'
    } else if (
      fnCursor.parent?.type === 'VariableDeclarator' &&
      fnCursor.parent.init === fnCursor &&
      fnCursor.parent.id?.type === 'Identifier' &&
      fnCursor.parent.parent?.kind === 'const'
    ) {
      boundId = fnCursor.parent.id
      isExportedHelper = fnCursor.parent.parent.parent?.type === 'ExportNamedDeclaration'
    }

    if (paramIndex === 0 && isDirectNavIsActiveSink(fn, seen)) {
      return true
    }

    if (paramIndex === 0 && hasTypedRoutePredicateAnnotation(fn)) {
      if (boundId && callableHasContradictoryCall(boundId, 0, new Set(), seen)) {
        return false
      }
      return true
    }

    if (!boundId || isExportedHelper) return false
    return allHelperAliasesReceiveProvenPathname(boundId, paramIndex, seen)
  }

  /** Classifies an expression's proven browser/router navigation origin via ESLint scope bindings. */
  function classifyNavigationValue(rawNode, seen = new Set()) {
    const node = unwrapExpression(rawNode)
    if (!node || seen.has(node)) return null
    seen.add(node)

    if (node.type === 'MemberExpression') {
      const objKind = classifyNavigationValue(node.object, seen)
      if (!objKind) return null
      if (
        node.computed &&
        node.property?.type === 'Literal' &&
        typeof node.property.value === 'number'
      ) {
        return stepNavigationKind(objKind, { kind: 'index', index: node.property.value })
      }
      const prop = propertyName(node)
      if (typeof prop !== 'string') return null
      return stepNavigationKind(objKind, { kind: 'prop', key: prop })
    }

    if (node.type === 'CallExpression') {
      const callee = unwrapExpression(node.callee)
      if (callee?.type === 'MemberExpression') {
        const method = propertyName(callee)
        if (method === 'getLocation' && classifyNavigationValue(callee.object, seen) === 'router') {
          return 'location'
        }
      }
      const hook = locationImportOrigin(callee)
      if (!hook) return null
      if (pathnameHooks.has(hook.name)) return 'pathname'
      if (hook.name === 'useResolvedPath') {
        const arg = node.arguments[0]
        if (!arg || arg.type === 'SpreadElement') return null
        const argKind = classifyNavigationValue(arg, seen)
        return argKind === 'pathname' || argKind === 'location' ? 'location' : null
      }
      if (hook.name === 'useLocation' && hook.source === 'wouter') return 'wouter-tuple'
      if (locationHooks.has(hook.name)) return 'location'
      if (hook.name === 'useRoute' && hook.source === 'vue-router') return 'vue-route'
      if (hook.name === 'useRouter' && hook.source === 'next/router') return 'next-router'
      if (hook.name === 'useRouterState' && /^@tanstack\//.test(hook.source)) return 'router-state'
      if (pathnameRouterFactories.has(hook.name)) return 'router'
      return null
    }

    if (node.type === 'LogicalExpression' && (node.operator === '??' || node.operator === '||')) {
      const leftKind = classifyNavigationValue(node.left, seen)
      if (leftKind === 'pathname') {
        if (node.right?.type === 'Literal' && typeof node.right.value === 'string')
          return 'pathname'
        if (classifyNavigationValue(node.right, seen) === 'pathname') return 'pathname'
      }
      return null
    }

    if (node.type === 'Identifier') {
      if (isUnshadowedGlobal(node, 'window') || isUnshadowedGlobal(node, 'globalThis')) {
        return 'window'
      }
      if (isUnshadowedGlobal(node, 'location')) return 'location'
      const variable = binding(node)
      if (!variable || variable.defs.length !== 1) return null
      const [def] = variable.defs
      if (def?.type === 'Variable' && def.parent?.kind === 'const' && def.node.init) {
        const chain = patternAccessChain(def)
        if (!chain) return null
        let kind = classifyNavigationValue(def.node.init, seen)
        for (const step of chain) kind = stepNavigationKind(kind, step)
        return kind
      }
      if (def?.type === 'Parameter') {
        if (variable.references.some((ref) => ref.isWrite() && ref.identifier !== def.name)) {
          return null
        }
        return isProvenPathnameParam(def, seen) ? 'pathname' : null
      }
    }

    return null
  }

  /** Returns whether `current` is compared against or matched with `.startsWith(...)` on a proven navigation pathname. */
  function isPathnamePredicate(current, parent) {
    if (
      parent?.type === 'BinaryExpression' &&
      (parent.operator === '===' ||
        parent.operator === '!==' ||
        parent.operator === '==' ||
        parent.operator === '!=')
    ) {
      const other =
        parent.left === current ? parent.right : parent.right === current ? parent.left : null
      return Boolean(other && classifyNavigationValue(other) === 'pathname')
    }
    if (parent?.type === 'CallExpression' && parent.arguments[0] === current) {
      const callee = unwrapExpression(parent.callee)
      if (callee?.type === 'MemberExpression' && propertyName(callee) === 'startsWith') {
        return classifyNavigationValue(callee.object) === 'pathname'
      }
    }
    return false
  }

  /** Whether a value reaches only proven navigation/routing sinks. */
  function isNavigationOnlyValue(node, apiPrefixed, seen = new Set()) {
    if (!node || seen.has(node)) return false
    seen.add(node)

    const { current, parent } = unwrapValue(node)

    if (!apiPrefixed && isPathnamePredicate(current, parent)) {
      return true
    }

    if (parent?.type === 'JSXAttribute') {
      const attrName = parent.name?.name
      return (
        attrName === 'to' ||
        attrName === 'href' ||
        (attrName === 'path' && jsxElementName(parent.parent?.name) === 'Route')
      )
    }

    if (parent?.type === 'CallExpression') {
      const name = origin(parent.callee)
      if (
        (parent.arguments[0] === current && navigationFunctions.has(name)) ||
        (parent.arguments[1] === current && ['matchPath', 'matchRoutePattern'].includes(name))
      ) {
        return true
      }
      if (!apiPrefixed && isBrowserNavigationCall(parent, current)) {
        return true
      }
    }

    if (!apiPrefixed && parent?.type === 'AssignmentExpression') {
      if (isBrowserLocationAssignment(parent, current)) return true
    }

    if (parent?.type === 'Property' && parent.value === current) {
      if (isNavigationObjectProperty(parent, apiPrefixed, seen)) return true
    }

    // Non-exported `const` read exclusively in navigation sinks.
    if (
      parent?.type === 'VariableDeclarator' &&
      parent.init === current &&
      parent.id.type === 'Identifier' &&
      parent.parent.kind === 'const' &&
      parent.parent.parent.type !== 'ExportNamedDeclaration'
    ) {
      const reads = binding(parent.id)?.references.filter((reference) => reference.isRead())
      return Boolean(
        reads?.length &&
        reads.every(({ identifier }) =>
          isNavigationOnlyValue(identifier, apiPrefixed, new Set(seen)),
        ),
      )
    }

    // Navigation helper function whose in-file calls all reach proven navigation sinks.
    const helper = enclosingNamedFunction(current)
    if (helper && !seen.has(helper.fn)) {
      seen.add(helper.fn)
      if (helper.isExported && apiPrefixed) return false
      const reads = binding(helper.id)?.references.filter((reference) => reference.isRead())
      if (
        reads?.length &&
        reads.every(({ identifier }) => {
          const call = identifier.parent
          return (
            call?.type === 'CallExpression' &&
            call.callee === identifier &&
            isNavigationOnlyValue(call, apiPrefixed, seen)
          )
        })
      ) {
        return true
      }
    }

    return false
  }

  return (node, value) => isNavigationOnlyValue(node, isApiPrefixedValue(value, base))
}

const rule = {
  meta: {
    type: 'problem',
    docs: { description: 'Use the generated resource client for API routes it covers.' },
    schema: [{ type: 'object' }],
    messages: {
      generatedClient:
        'Do not hardcode API route `{{route}}`. Import {{calls}} from `{{module}}` instead (or pass client-side page paths directly to `to`, `href`, `<Route path>`, or `navigate(...)`).',
    },
  },
  create(context) {
    const { registrations, apiBase = '/api' } = context.options[0]
    const routes = registrations.flatMap(({ clients, uncovered }) => [
      ...clients.flatMap((client) =>
        client.routes.map((route) => ({ ...routeShape(route.path), route, client })),
      ),
      ...uncovered.map((path) => routeShape(path)),
    ])
    const base = apiBase.replace(/\/+$/, '')
    const isNavigation = navigationTargets(context.sourceCode, base)

    const report = (node, value) => {
      if (
        !value ||
        (!value.startsWith('/') && !value.startsWith(DYNAMIC) && !value.startsWith('http'))
      )
        return
      const matches = matchRoutes(value, routes, base)
      if (!matches.length || isNavigation(node, value)) return
      const { client, route } = matches[0]
      const clientMatches = matches.filter((entry) => entry.client === client)
      const listHookBases = new Set(
        clientMatches
          .filter(
            ({ route: candidate }) =>
              candidate.methods === 'GET' && /^use[A-Z]/.test(candidate.exportName),
          )
          .map(({ route: candidate }) => candidate.exportName.replace(/Collection$/, '')),
      )
      const calls = clientMatches.map(({ route: matchedRoute }) => {
        const isPaginationVariant =
          matchedRoute.methods === 'GET' &&
          matchedRoute.exportName.endsWith('Page') &&
          listHookBases.has(matchedRoute.exportName.slice(0, -4))
        const suffix = isPaginationVariant
          ? `${matchedRoute.methods}, paginated`
          : matchedRoute.methods
        return `\`${matchedRoute.exportName}\` (${suffix})`
      })
      context.report({
        node,
        messageId: 'generatedClient',
        data: { calls: [...new Set(calls)].join(' or '), module: client.path, route: route.path },
      })
    }
    return {
      Literal(node) {
        if (typeof node.value === 'string') report(node, node.value)
      },
      TemplateLiteral(node) {
        if (node.quasis.some((quasi) => quasi.value.cooked === null)) return
        let value = node.quasis[0].value.cooked
        for (const [index, expression] of node.expressions.entries()) {
          const literal =
            expression.type === 'Literal' && ['string', 'number'].includes(typeof expression.value)
              ? String(expression.value)
              : DYNAMIC
          value += literal + node.quasis[index + 1].value.cooked
        }
        report(node, value)
      },
    }
  },
}

/**
 * Read exported `use*` hook names from a generated resource client file.
 *
 * @param {URL} fileUrl - File URL of the generated resource client.
 * @returns {Set<string>} Exported hook identifiers.
 */
function exportedHookNames(fileUrl) {
  try {
    const source = readFileSync(fileUrl, 'utf8')
    const names = new Set()
    for (const match of source.matchAll(
      /\bexport\s+(?:async\s+)?(?:function|const)\s+(use[A-Z][\w$]*)\b/g,
    )) {
      names.add(match[1])
    }
    return names
  } catch (_error) {
    // Missing or unreadable files are handled by the stat check; return no extra exports.
    return new Set()
  }
}

/**
 * Append `use*Page` pagination hook alternatives next to matching GET collection hooks.
 *
 * @param {Array<{ path: string; methods: string; exportName: string }>} routes - Registered routes.
 * @param {Set<string>} exports - Hook identifiers exported by the generated client file.
 * @returns {Array<{ path: string; methods: string; exportName: string }>} Enriched route list.
 */
function withPaginationRouteAlternatives(routes, exports) {
  if (!exports.size) return routes
  const seen = new Set(
    routes.map((route) => `${route.path}\0${route.methods}\0${route.exportName}`),
  )
  const enriched = []
  for (const route of routes) {
    enriched.push(route)
    if (route.methods !== 'GET' || !/^use[A-Z]/.test(route.exportName)) continue
    if (route.exportName.endsWith('Page')) continue
    const baseName = route.exportName.replace(/Collection$/, '')
    const pageHook = `${baseName}Page`
    const key = `${route.path}\0GET\0${pageHook}`
    if (exports.has(pageHook) && !seen.has(key)) {
      seen.add(key)
      enriched.push({ path: route.path, methods: 'GET', exportName: pageHook })
    }
  }
  return enriched
}

/**
 * Install the rule only in a workspace that has generated clients. Load this check even when
 * the app never imported a missing client, so a recursive removal cannot make lint pass.
 */
export function generatedResourceClientConfig(registrations, configUrl, apiBase) {
  if (!registrations.length) return []
  const normalizedRegistrations = registrations.map((registration) => {
    const { args, clients } = registration
    const normalizedClients = clients.map((client) => {
      const { path, view } = client
      for (const file of [path, ...(view ? [view] : [])]) {
        if (!statSync(new URL(file, configUrl), { throwIfNoEntry: false })?.isFile()) {
          const command = args.map((arg) => (/^[\w./@-]+$/.test(arg) ? arg : JSON.stringify(arg)))
          throw new Error(
            `Generated resource client ${file} is missing. Run mlcl resources ${command.join(' ')} from the project root.`,
          )
        }
      }
      const exports = exportedHookNames(new URL(path, configUrl))
      const routes = withPaginationRouteAlternatives(client.routes, exports)
      return routes === client.routes ? client : { ...client, routes }
    })
    return { ...registration, clients: normalizedClients }
  })
  return [
    {
      basePath: dirname(fileURLToPath(configUrl)),
      ignores: [
        'eslint.config.*',
        'eslint-rules/**',
        'src/resources/**',
        '**/__tests__/**',
        '**/*.test.*',
        '**/*.spec.*',
      ],
      plugins: { 'molecule-resources': { rules: { 'prefer-generated-client': rule } } },
      rules: {
        'molecule-resources/prefer-generated-client': [
          'error',
          { registrations: normalizedRegistrations, apiBase },
        ],
      },
    },
  ]
}
