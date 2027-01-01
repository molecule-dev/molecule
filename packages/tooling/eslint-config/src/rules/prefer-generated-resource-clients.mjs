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

const wrappers = new Set([
  'ChainExpression',
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSNonNullExpression',
  'TSSatisfiesExpression',
  'TSTypeAssertion',
])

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

/** Returns whether a TypeScript type annotation references a route type. */
function typeAnnotationMentionsRoute(tsNode) {
  if (!tsNode) return false
  switch (tsNode.type) {
    case 'TSTypeAnnotation':
      return typeAnnotationMentionsRoute(tsNode.typeAnnotation)
    case 'TSArrayType':
    case 'TSTypeOperator':
      return typeAnnotationMentionsRoute(tsNode.typeAnnotation ?? tsNode.elementType)
    case 'TSTypeReference': {
      const name =
        tsNode.typeName?.type === 'Identifier'
          ? tsNode.typeName.name
          : tsNode.typeName?.type === 'TSQualifiedName'
            ? tsNode.typeName.right?.name
            : undefined
      if (name && routeTypeNamePattern.test(name)) return true
      const typeArgs = tsNode.typeArguments?.params ?? tsNode.typeParameters?.params ?? []
      return typeArgs.some((param) => typeAnnotationMentionsRoute(param))
    }
    case 'TSUnionType':
    case 'TSIntersectionType':
      return tsNode.types.some((member) => typeAnnotationMentionsRoute(member))
    default:
      return false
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

  /** Returns whether references to a value or object property flow into an HTTP sink. */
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
        (parent.type === 'ArrayExpression' && parent.elements.includes(current)) ||
        (parent.type === 'SpreadElement' && parent.argument === current))
    ) {
      current = parent
      parent = current.parent
    }
    if (!parent) return false

    // Reading the path/to/href property off the object (e.g. `item.href`, `route.path`).
    if (
      parent.type === 'MemberExpression' &&
      parent.object === current &&
      (!targetPropName || propertyName(parent) === targetPropName)
    ) {
      if (isNavigationOnlyValue(parent, false, new Set(seen))) return false
      const { current: expr, parent: exprParent } = unwrapValue(parent)
      if (exprParent?.type === 'CallExpression' && exprParent.arguments.includes(expr)) {
        return true
      }
      if (
        exprParent?.type === 'VariableDeclarator' &&
        exprParent.init === expr &&
        exprParent.id.type === 'Identifier'
      ) {
        const reads = binding(exprParent.id)?.references.filter((r) => r.isRead()) ?? []
        return reads.some(
          ({ identifier }) => !isNavigationOnlyValue(identifier, false, new Set(seen)),
        )
      }
      return false
    }

    if (parent.type === 'CallExpression' && parent.arguments.includes(current)) {
      if (isHttpCall(parent)) return true
      return false
    }

    // Collection iteration such as `items.forEach((item) => fetch(item.href))`.
    if (
      parent.type === 'MemberExpression' &&
      parent.object === current &&
      parent.parent?.type === 'CallExpression' &&
      parent.parent.callee === parent &&
      ['map', 'forEach', 'flatMap', 'filter', 'find'].includes(propertyName(parent))
    ) {
      const callback = parent.parent.arguments[0]
      if (
        callback &&
        (callback.type === 'ArrowFunctionExpression' || callback.type === 'FunctionExpression') &&
        callback.params[0]?.type === 'Identifier'
      ) {
        const paramReads = binding(callback.params[0])?.references.filter((r) => r.isRead()) ?? []
        return paramReads.some(({ identifier }) =>
          referenceFlowsToHttpSink(identifier, targetPropName, seen),
        )
      }
    }

    if (
      parent.type === 'VariableDeclarator' &&
      parent.init === current &&
      parent.id.type === 'Identifier'
    ) {
      const reads = binding(parent.id)?.references.filter((r) => r.isRead()) ?? []
      return reads.some(({ identifier }) =>
        referenceFlowsToHttpSink(identifier, targetPropName, seen),
      )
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

  /** Whether a value reaches only proven navigation/routing sinks. */
  function isNavigationOnlyValue(node, apiPrefixed, seen = new Set()) {
    if (!node || seen.has(node)) return false
    seen.add(node)

    const { current, parent } = unwrapValue(node)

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
        reads.every(({ identifier }) => isNavigationOnlyValue(identifier, apiPrefixed, seen)),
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
