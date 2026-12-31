import { reactStateFlow } from './react-state-flow.mjs'

export default {
  meta: {
    type: 'problem',
    schema: [],
    docs: {
      description: 'Hydrate editable fields when their record arrives while preserving edits.',
    },
    messages: {
      overwrite:
        'This effect can overwrite typed edits.{{detail}} Fix: gate rendering until loaded (`if (!record) return null; return <Form key={record.id} record={record} />` with `useState(record.field)`), use `useForm({ values: record })` from `@molecule/app-react`, or guard a single scalar field with `if (dirtyRef.current) return` set in `onChange`.',
      unfilled:
        'This multi-field draft uses one dirty flag, which skips filling pristine sibling fields after an edit. Fix: gate rendering until loaded (`if (!record) return null; return <Form key={record.id} record={record} />` with `useState(record.field)`) or use `useForm({ defaultValues, values: record })` from `@molecule/app-react`.',
      earlyMount:
        "This keyed form mounts before its record finishes loading, so `useState` captures empty defaults. Fix: wait for the record before rendering (`if (id && !record) return null; return <Form key={record?.id ?? 'new'} record={record} />`) or use `useForm({ values: record })` from `@molecule/app-react`.",
    },
  },
  create(context) {
    return {
      'Program:exit'() {
        const flow = reactStateFlow(context)
        const {
          walk,
          unwrap,
          variable,
          stateFor,
          member,
          attr,
          expression,
          callback,
          effects,
          guarded,
        } = flow
        const fields = []
        const keyedChildren = []
        // Editability is a state/control fact, independent of how a handler is spelled.
        // A curried helper, useCallback or object method must not hide the field.
        const mutators = (state) => {
          const byFn = new Map()
          for (const ref of state.setter.references) {
            if (!ref.isRead()) continue
            if (effects.some((effect) => flow.contains(effect.node, ref.identifier))) continue
            const fn = flow.owner(ref.identifier)
            if (!fn) continue
            const name = fn.id ?? (fn.parent?.type === 'VariableDeclarator' ? fn.parent.id : null)
            if (name && variable(name)?.references.length === 0) continue
            const callLine = ref.identifier.loc?.start.line ?? null
            const existing = byFn.get(fn)
            if (!existing) byFn.set(fn, { fn, body: fn.body, callLine })
            else if (
              callLine !== null &&
              (existing.callLine === null || callLine < existing.callLine)
            )
              existing.callLine = callLine
          }
          return [...byFn.values()]
        }
        // A controlled value is a draft only if its own input handler stores it
        // synchronously. Resolve same-file definitions, including factories, but
        // stop at imports, deferred callbacks and the first await of each function.
        const inputStores = (handler, state) => {
          const seen = new Set()
          const dereference = (node, aliases, visited = new Set()) => {
            node = unwrap(node)
            const binding = variable(node)
            if (!binding || visited.has(binding)) return node
            visited.add(binding)
            if (aliases.has(binding)) return dereference(aliases.get(binding), aliases, visited)
            const def = binding.defs[0]
            if (def?.type === 'FunctionName') return def.node
            if (
              def?.type === 'Variable' &&
              def.parent.kind === 'const' &&
              def.node.id.type === 'Identifier'
            )
              return dereference(def.node.init, aliases, visited)
            return node
          }
          const bind = (fn, args, aliases) => {
            const next = new Map(aliases)
            fn.params.forEach((param, i) => {
              if (param.type === 'Identifier' && args[i]) next.set(variable(param), args[i])
            })
            return next
          }
          const firstAwait = (fn) => {
            let end = Infinity
            walk(
              fn.body,
              (part) => {
                if (part.type === 'AwaitExpression') end = Math.min(end, part.range[0])
              },
              (part) => !flow.isFunction(part),
            )
            return end
          }
          const functionOf = (value, aliases) => {
            value = dereference(value, aliases)
            if (value?.type === 'CallExpression' && flow.react(value.callee, 'useCallback'))
              value = dereference(value.arguments[0], aliases)
            if (value?.type === 'MemberExpression') {
              const owners = new Set()
              const object = dereference(value.object, aliases, owners)
              const readonly = () => {
                for (const binding of owners) {
                  if (
                    binding.defs.some(
                      (def) => def.node?.parent?.parent?.type === 'ExportNamedDeclaration',
                    )
                  )
                    return false
                  for (const reference of binding.references) {
                    if (!reference.isRead()) continue
                    const identifier = reference.identifier
                    const parent = identifier.parent
                    if (
                      parent?.type === 'VariableDeclarator' &&
                      parent.init === identifier &&
                      parent.id.type === 'Identifier' &&
                      parent.parent.kind === 'const'
                    ) {
                      const alias = variable(parent.id)
                      if (!alias) return false
                      owners.add(alias)
                      continue
                    }
                    if (parent?.type !== 'MemberExpression' || parent.object !== identifier)
                      return false
                    let access = parent
                    while (
                      access.parent?.type === 'MemberExpression' &&
                      access.parent.object === access
                    )
                      access = access.parent
                    const use = access.parent
                    if (
                      (use?.type === 'AssignmentExpression' && use.left === access) ||
                      (use?.type === 'UpdateExpression' && use.argument === access) ||
                      (use?.type === 'UnaryExpression' && use.operator === 'delete') ||
                      (use?.type === 'CallExpression' && use.callee === access && access !== value)
                    )
                      return false
                  }
                }
                return true
              }
              let prop
              if (
                object?.type === 'ObjectExpression' &&
                !object.properties.some(
                  (part) => part.type === 'Property' && part.kind !== 'init',
                ) &&
                readonly()
              )
                for (const part of object.properties.toReversed()) {
                  // Later properties win. An opaque override cannot certify a handler.
                  if (
                    part.type === 'SpreadElement' ||
                    (part.computed && part.key.type !== 'Literal')
                  )
                    break
                  if (
                    part.type !== 'Property' ||
                    String(part.key.name ?? part.key.value) !== member(value)
                  )
                    continue
                  if (part.kind === 'init') prop = part
                  break
                }
              value = prop && dereference(prop.value, aliases)
            }
            return flow.isFunction(value) ? value : null
          }
          const invoke = (fn, aliases) => {
            if (!fn || seen.has(fn)) return false
            seen.add(fn)
            const end = firstAwait(fn)
            let stored = false
            walk(
              fn.body,
              (part) => {
                if (part.type !== 'CallExpression' || part.range[1] > end) return
                const callee = dereference(part.callee, aliases)
                if (variable(callee) === state.setter) stored = true
                const called = functionOf(callee, aliases)
                if (called && invoke(called, bind(called, part.arguments, aliases))) stored = true
              },
              (part) => !flow.isFunction(part) && part.range[0] < end,
            )
            seen.delete(fn)
            return stored
          }
          const entries = (node, aliases, factories = new Set()) => {
            node = dereference(node, aliases)
            if (!node) return false
            if (variable(node) === state.setter) return true
            const direct = functionOf(node, aliases)
            if (direct) return invoke(direct, aliases)
            if (node.type !== 'CallExpression') return false
            const factory = functionOf(node.callee, aliases)
            if (!factory || factory.async || factories.has(factory)) return false
            const next = bind(factory, node.arguments, aliases)
            const visited = new Set(factories).add(factory)
            const returns = []
            if (factory.body.type !== 'BlockStatement') returns.push(factory.body)
            else
              walk(
                factory.body,
                (part) => {
                  if (part.type === 'ReturnStatement' && part.argument) returns.push(part.argument)
                },
                (part) => !flow.isFunction(part),
              )
            return returns.some((value) => entries(value, next, visited))
          }
          return entries(handler, new Map())
        }
        walk(flow.source.ast, (node) => {
          if (node.type !== 'JSXOpeningElement') return
          if (node.name.type === 'JSXIdentifier' && attr(node, 'key')) keyedChildren.push(node)
          const value = expression(attr(node, 'value')) ?? expression(attr(node, 'checked'))
          let root =
            value?.type === 'LogicalExpression' && value.operator === '??'
              ? unwrap(value.left)
              : value
          while (root?.type === 'MemberExpression') root = unwrap(root.object)
          const state = stateFor(root)
          const handler = expression(attr(node, 'onChange')) ?? expression(attr(node, 'onInput'))
          if (!state || !handler) return
          const mutations = mutators(state)
          if (inputStores(handler, state))
            fields.push({ node, state, change: callback(handler), mutations, value })
        })
        // A dirty witness must be written by this field's own change handler.
        const mutatorGuards = (body) => {
          const guards = []
          walk(
            body,
            (part) => {
              if (
                part.type === 'AssignmentExpression' &&
                part.operator === '=' &&
                member(part.left) === 'current' &&
                part.right.value === true
              ) {
                const ref = variable(part.left.object)
                const initial = flow.init(part.left.object)
                if (
                  ref &&
                  initial?.type === 'CallExpression' &&
                  flow.react(initial.callee, 'useRef') &&
                  initial.arguments[0]?.value === false
                )
                  guards.push({
                    target: (node) => member(node) === 'current' && variable(node.object) === ref,
                    ref: true,
                    binding: ref,
                    label: `${ref.name}.current`,
                  })
              }
              if (part.type === 'CallExpression' && part.arguments[0]?.value === true) {
                const state = flow.states.find(
                  (item) => variable(part.callee) === item.setter && item.initial?.value === false,
                )
                if (state)
                  guards.push({
                    target: (node) => variable(node) === state.value,
                    ref: false,
                    binding: state.value,
                    label: state.value.name,
                  })
              }
            },
            (part) => !flow.isFunction(part),
          )
          return guards
        }
        const sameGuard = (left, right) => left.binding === right.binding && left.ref === right.ref
        const inspectDirtyGuards = (field) => {
          // One logical field may use a local helper without a call graph. Every
          // mutator of that state must set the same dirty witness. Multiple-field
          // drafts cannot use one witness to skip their initial fill.
          const entries = field.mutations.map((mutation) => ({
            mutation,
            guards: mutatorGuards(mutation.body),
          }))
          const candidates = []
          for (const entry of entries)
            for (const guard of entry.guards)
              if (!candidates.some((other) => sameGuard(other, guard))) candidates.push(guard)
          const complete = []
          const partial = []
          for (const guard of candidates) {
            const missing = entries
              .filter((entry) => !entry.guards.some((other) => sameGuard(other, guard)))
              .map((entry) => entry.mutation)
            if (missing.length === 0 && entries.length > 0) complete.push(guard)
            else if (missing.length > 0) partial.push({ guard, missing })
          }
          return { complete, partial }
        }
        const describeMutation = (mutation, ownerFn, setterName) => {
          const { fn, callLine } = mutation
          if (fn === ownerFn) {
            return callLine ? `\`${setterName}\` (line ${callLine})` : `\`${setterName}\``
          }
          const cbLine = fn.loc?.start.line ?? callLine
          let label = 'callback'
          if (fn.id?.name) label = `\`${fn.id.name}\``
          else if (fn.parent?.type === 'VariableDeclarator' && fn.parent.id.type === 'Identifier')
            label = `\`${fn.parent.id.name}\``
          else if (fn.parent?.type === 'Property' && !fn.parent.computed)
            label = `\`${fn.parent.key.name ?? fn.parent.key.value}\``
          else if (
            fn.parent?.type === 'JSXExpressionContainer' &&
            fn.parent.parent?.type === 'JSXAttribute'
          )
            label = `\`${fn.parent.parent.name.name}\` callback`
          const setterPart =
            callLine && cbLine && callLine !== cbLine
              ? `\`${setterName}\` (line ${callLine})`
              : `\`${setterName}\``
          return cbLine ? `${setterPart} in ${label} (line ${cbLine})` : `${setterPart} in ${label}`
        }
        const constantSeed = (node, seen = new Set()) => {
          node = unwrap(node)
          if (!node || seen.has(node)) return false
          seen.add(node)
          if (node.type === 'Literal') return true
          if (node.type === 'ArrayExpression')
            return node.elements.every((part) => constantSeed(part, new Set(seen)))
          if (node.type === 'ObjectExpression')
            return node.properties.every(
              (part) => part.type === 'Property' && constantSeed(part.value, new Set(seen)),
            )
          const key = member(node)
          if (key != null) {
            const object = unwrap(flow.init(node.object) ?? node.object)
            if (object?.type !== 'ObjectExpression') return false
            for (const part of object.properties.toReversed()) {
              if (part.type !== 'Property' || (part.computed && part.key.type !== 'Literal'))
                return false
              if (String(part.key.name ?? part.key.value) === String(key))
                return part.kind === 'init' && constantSeed(part.value, seen)
            }
            return false
          }
          return constantSeed(flow.init(node), seen)
        }
        // A scalar dirty witness preserves one value. On an initially defaulted
        // object shared by several inputs, it can prevent the *other* inputs from
        // ever receiving their first record. Already-prefilled objects remain valid.
        const defaultedAggregate = (state, editable) => {
          const path = (node) => {
            node = unwrap(node)
            if (node?.type === 'MemberExpression') {
              const key = member(node)
              return key == null ? null : `${path(node.object)}.${key}`
            }
            return variable(node) === state.value ? '' : null
          }
          if (
            new Set(editable.map((field) => path(field.value)).filter((key) => key !== null)).size <
            2
          )
            return false
          return constantSeed(state.initial)
        }
        const unavailable = (field, target, settled) => {
          if (target && guarded(field.node, field.state.owner, target, settled)) return true
          for (
            let element = field.node.parent;
            element && element !== field.state.owner;
            element = element.parent
          ) {
            if (element.type !== 'JSXElement') continue
            const opening = element.openingElement
            const nativeFieldset =
              opening.name.type === 'JSXIdentifier' && opening.name.name === 'fieldset'
            if (opening !== field.node && !nativeFieldset) continue
            for (const name of ['disabled', ...(opening === field.node ? ['readOnly'] : [])]) {
              const attribute = attr(opening, name)
              if (!attribute) continue
              if (attribute.value === null || expression(attribute)?.value === true) return true
              // The field is editable only when this disabled/readOnly expression is false.
              if (target && flow.implies(expression(attribute), false, target, settled)) return true
            }
          }
          return false
        }
        // A route key is already stable before its loaded record arrives. Follow the
        // JSX prop into the local child's editable initializers to prove that the
        // first render can capture an unloaded record.
        const sameRead = (left, right) => {
          left = unwrap(left)
          right = unwrap(right)
          const binding = variable(left)
          if (binding) return variable(right) === binding
          return (
            member(left) != null &&
            member(left) === member(right) &&
            sameRead(left.object, right.object)
          )
        }
        const readsProp = (state, name) => {
          const param = state.owner.params[0]
          const props = variable(param)
          const part =
            param?.type === 'ObjectPattern'
              ? param.properties.find((part) => (part.key?.name ?? part.key?.value) === name)
              : null
          const local = variable(
            part?.value.type === 'AssignmentPattern' ? part.value.left : part?.value,
          )
          let reads = false
          walk(state.initial, (node) => {
            if (local && variable(node) === local) reads = true
            if (props && member(node) === name && variable(node.object) === props) reads = true
          })
          return reads
        }
        // A route-keyed form can also receive a truthy object from local state before
        // its effect replaces that object with the loaded record. A truthiness guard
        // over that state admits the placeholder. Keep other readiness guards opaque.
        const earlyRecord = (value, identity, conditions) => {
          const branches =
            value?.type === 'ConditionalExpression' ? [value.consequent, value.alternate] : [value]
          const read = branches.find((branch) => stateFor(branch))
          const state = stateFor(read)
          if (!state || !branches.every((branch) => branch === read || constantSeed(branch)))
            return false
          const seed = state.initial
          if (seed?.type !== 'ConditionalExpression' || !sameRead(seed.test, identity)) return false
          const placeholder = flow.init(seed.consequent) ?? unwrap(seed.consequent)
          if (placeholder?.type !== 'ObjectExpression' || !constantSeed(placeholder)) return false
          const replaces = effects.some(({ writes }) =>
            writes.some(
              ({ state: target, async, argument }) =>
                target === state && async && !flow.isFunction(argument) && !constantSeed(argument),
            ),
          )
          if (!replaces) return false
          const session = (node) => {
            const binding = variable(member(node) == null ? node : node.object)?.defs[0]
            const call = binding?.node?.init
            const imported = variable(call?.callee)?.defs[0]
            return (
              imported?.type === 'ImportBinding' &&
              imported.parent.source.value === '@molecule/app-react' &&
              imported.node.imported?.name === 'useAuth'
            )
          }
          const admits = (test, truth) => {
            test = unwrap(test)
            if (sameRead(test, read) || sameRead(test, identity)) return truth
            if (test?.type === 'UnaryExpression' && test.operator === '!')
              return admits(test.argument, !truth)
            // A session check can coexist with an edit that still needs to load its record.
            return (
              test?.type === 'BinaryExpression' &&
              ['===', '!=='].includes(test.operator) &&
              ((test.right.type === 'Literal' && session(test.left)) ||
                (test.left.type === 'Literal' && session(test.right)))
            )
          }
          return conditions.every(([test, truth]) => admits(test, truth))
        }
        if (fields.length)
          for (const node of keyedChildren) {
            const definition = variable(node.name)?.defs[0]
            const child =
              definition?.type === 'FunctionName' ? definition.node : callback(node.name)
            if (!child) continue
            const editable = fields.filter(
              (field) => field.state.owner === child && !unavailable(field),
            )
            // Only explicit props after the last spread have a known value. A spread
            // can replace either the key or the record passed to the child.
            const attributes = node.attributes.slice(
              node.attributes.findLastIndex((part) => part.type === 'JSXSpreadAttribute') + 1,
            )
            const keyProp = expression(attributes.findLast((part) => part.name.name === 'key'))
            const keyBinding = variable(keyProp)?.defs[0]
            const key =
              keyBinding?.node.id?.type === 'Identifier' ? (flow.init(keyProp) ?? keyProp) : keyProp
            const identity =
              key?.type === 'LogicalExpression' &&
              ['??', '||'].includes(key.operator) &&
              key.right.type === 'Literal'
                ? unwrap(key.left)
                : key
            if (!editable.length || !identity || (!variable(identity) && member(identity) == null))
              continue
            const conditions = flow.conditions(node, flow.owner(node))
            const seen = new Set(['key'])
            for (const prop of attributes.toReversed()) {
              const name = prop.name.name
              if (seen.has(name)) continue
              seen.add(name)
              const value = expression(prop)
              if (earlyRecord(value, identity, conditions)) {
                if (editable.some(({ state }) => readsProp(state, name)))
                  context.report({ node: prop, messageId: 'earlyMount' })
                continue
              }
              const nullFallback =
                value?.type === 'LogicalExpression' &&
                ['??', '||'].includes(value.operator) &&
                (value.right.value === null || value.right.name === 'undefined')
              const record = nullFallback ? unwrap(value.left) : value
              // An optional access can supply the same missing seed as an explicit
              // fallback. Its receiver is also a valid readiness guard.
              let access = record
              while (member(access) != null && !access.optional) access = unwrap(access.object)
              const receiver =
                access?.type === 'MemberExpression' && access.optional
                  ? unwrap(access.object)
                  : null
              if ((!nullFallback && (!receiver || constantSeed(receiver))) || constantSeed(record))
                continue
              const loaded = (part) => sameRead(part, record) || sameRead(part, receiver)
              let keyPart = identity
              while (member(keyPart) != null && !loaded(keyPart)) keyPart = unwrap(keyPart.object)
              if (loaded(keyPart)) continue
              const ready = conditions.some(([test, truth]) => {
                if (flow.implies(test, truth, loaded, true)) return true
                // A create/edit form can mount without a record on the create route.
                // Its edit guard must cover the same identity used to key the child.
                if (truth || test.type !== 'LogicalExpression' || test.operator !== '&&')
                  return false
                return [
                  [test.left, test.right],
                  [test.right, test.left],
                ].some(
                  ([id, pending]) =>
                    sameRead(id, identity) && flow.implies(pending, true, loaded, false),
                )
              })
              if (!ready && editable.some(({ state }) => readsProp(state, name)))
                context.report({ node: prop, messageId: 'earlyMount' })
            }
          }
        const livePreference = (write, field) => {
          // These framework contracts publish the selection immediately. Mirroring their
          // notification is not asynchronous draft hydration. Match both ends, not names.
          const contracts = [
            ['useTranslation', 'locale', 'setLocale'],
            ['useTheme', 'mode', 'setTheme'],
          ]
          return contracts.some(([hook, valueName, setterName]) => {
            let matched = false
            walk(write.argument, (part) => {
              const definition = variable(part)?.defs[0]
              const declaration = definition?.node
              if (
                declaration?.type !== 'VariableDeclarator' ||
                declaration.id.type !== 'ObjectPattern' ||
                declaration.init?.type !== 'CallExpression'
              )
                return
              const imported = variable(declaration.init.callee)?.defs[0]
              if (
                imported?.type !== 'ImportBinding' ||
                imported.parent.source.value !== '@molecule/app-react' ||
                imported.node.imported?.name !== hook
              )
                return
              if (
                !declaration.id.properties.some(
                  (property) =>
                    property.key?.name === valueName && variable(property.value) === variable(part),
                )
              )
                return
              const setter = declaration.id.properties.find(
                (property) => property.key?.name === setterName,
              )?.value
              if (!setter) return
              const writes = []
              walk(field.change?.body, (call) => {
                if (call.type === 'CallExpression' && variable(call.callee) === field.state.setter)
                  writes.push(call.arguments[0])
              })
              walk(field.change?.body, (call) => {
                if (
                  call.type === 'CallExpression' &&
                  variable(call.callee) === variable(setter) &&
                  writes.some(
                    (value) =>
                      flow.source.getText(value) === flow.source.getText(call.arguments[0]),
                  )
                )
                  matched = true
              })
            })
            return matched
          })
        }
        const ROUTE_MODULES = new Set([
          'react-router',
          'react-router-dom',
          '@molecule/app-routing-react-router',
          '@molecule/app-react',
        ])
        const TUPLE_ROUTE_HOOKS = new Set(['useSearchParams', 'useConsumedSearchParam'])
        const OBJECT_ROUTE_HOOKS = new Set([
          'useParams',
          'useLocation',
          'useListRoute',
          'useQuery',
          'useRouter',
          'useMoleculeQuery',
          'useNativeRouteParams',
          'useMoleculeRouter',
        ])
        const ROUTE_READ_METHODS = new Set(['get', 'getAll', 'has', 'toString'])
        const MUTATING_SEARCH_PARAM_METHODS = new Set(['set', 'append', 'delete', 'sort'])
        const bindingIds = new WeakMap()
        let nextBindingId = 1
        const bindingId = (binding) => {
          if (!bindingIds.has(binding)) bindingIds.set(binding, nextBindingId++)
          return bindingIds.get(binding)
        }
        const routeHookKind = (callee) => {
          callee = unwrap(callee)
          let source = null
          let name = null
          if (callee?.type === 'MemberExpression' && !callee.computed) {
            const ns = variable(callee.object)?.defs[0]
            if (
              ns?.type === 'ImportBinding' &&
              ns.node.type === 'ImportNamespaceSpecifier' &&
              ROUTE_MODULES.has(ns.parent.source.value)
            ) {
              source = ns.parent.source.value
              name = callee.property.name
            }
          } else {
            const imported = variable(callee)?.defs[0]
            if (
              imported?.type === 'ImportBinding' &&
              ROUTE_MODULES.has(imported.parent.source.value)
            ) {
              source = imported.parent.source.value
              name = imported.node.imported?.name ?? null
            }
          }
          if (!source || !name) return null
          if (TUPLE_ROUTE_HOOKS.has(name)) return 'tuple'
          if (OBJECT_ROUTE_HOOKS.has(name)) return 'object'
          return null
        }
        const hasMutatingUse = (binding, forbidSearchParamMutations, visited = new Set()) => {
          if (!binding || visited.has(binding)) return false
          visited.add(binding)
          for (const ref of binding.references) {
            const id = ref.identifier
            const parent = id.parent
            if (
              parent?.type === 'VariableDeclarator' &&
              parent.init === id &&
              parent.id.type === 'Identifier'
            ) {
              const alias = variable(parent.id)
              if (alias && hasMutatingUse(alias, forbidSearchParamMutations, visited)) return true
            }
            let access = id
            while (
              (access.parent?.type === 'MemberExpression' && access.parent.object === access) ||
              access.parent?.type === 'ChainExpression'
            ) {
              access = access.parent
              if (access.type === 'ChainExpression') continue
              const container = access.parent?.type === 'ChainExpression' ? access.parent : access
              const use = container.parent
              if (
                (use?.type === 'AssignmentExpression' && use.left === container) ||
                (use?.type === 'UpdateExpression' && use.argument === container) ||
                (use?.type === 'UnaryExpression' && use.operator === 'delete')
              )
                return true
              if (
                forbidSearchParamMutations &&
                use?.type === 'CallExpression' &&
                use.callee === container &&
                MUTATING_SEARCH_PARAM_METHODS.has(member(access))
              )
                return true
            }
          }
          return false
        }
        const isImmutableRouteBinding = (binding, forbidSearchParamMutations) => {
          if (!binding || binding.defs.length !== 1) return false
          const def = binding.defs[0]
          if (def.type !== 'Variable' || def.parent.kind !== 'const') return false
          if (binding.references.some((ref) => ref.isWrite() && !ref.init)) return false
          return !hasMutatingUse(binding, forbidSearchParamMutations)
        }
        const patternPathToBinding = (pattern, targetBinding) => {
          if (!pattern) return null
          if (pattern.type === 'Identifier') return variable(pattern) === targetBinding ? [] : null
          if (pattern.type === 'AssignmentPattern') {
            const sub = patternPathToBinding(pattern.left, targetBinding)
            return sub ? [{ kind: 'default', defaultNode: pattern.right }, ...sub] : null
          }
          if (pattern.type === 'ObjectPattern') {
            for (const prop of pattern.properties) {
              if (prop.type === 'Property') {
                if (prop.computed && prop.key.type !== 'Literal') continue
                const sub = patternPathToBinding(prop.value, targetBinding)
                if (sub)
                  return [{ kind: 'prop', key: String(prop.key.name ?? prop.key.value) }, ...sub]
              } else if (prop.type === 'RestElement') {
                const sub = patternPathToBinding(prop.argument, targetBinding)
                if (sub) return [{ kind: 'rest' }, ...sub]
              }
            }
            return null
          }
          if (pattern.type === 'ArrayPattern') {
            for (const [index, el] of pattern.elements.entries()) {
              if (!el || el.type === 'RestElement') continue
              const sub = patternPathToBinding(el, targetBinding)
              if (sub) return [{ kind: 'index', key: index }, ...sub]
            }
            return null
          }
          return null
        }
        const initialExpr = (node) => {
          node = unwrap(node)
          if (!node) return null
          if (!flow.isFunction(node)) return node
          if (node.body.type !== 'BlockStatement') return unwrap(node.body)
          if (node.body.body.length === 1 && node.body.body[0].type === 'ReturnStatement')
            return unwrap(node.body.body[0].argument)
          return null
        }
        const analyzeRouteExpr = (node, ownerFn, seen = new Set()) => {
          node = unwrap(node)
          if (!node) return null
          if (node.type === 'Literal')
            return { kind: 'literal', key: JSON.stringify(['lit', typeof node.value, node.value]) }
          if (node.type === 'TemplateLiteral' && node.expressions.length === 0)
            return {
              kind: 'literal',
              key: JSON.stringify(['lit', 'string', node.quasis[0]?.value?.cooked ?? '']),
            }
          if (node.type === 'Identifier' && node.name === 'undefined' && !variable(node))
            return { kind: 'literal', key: '["lit","undefined",null]' }
          if (node.type === 'Identifier') {
            const binding = variable(node)
            if (!binding || seen.has(binding)) return null
            const def = binding.defs[0]
            if (!def || def.type !== 'Variable' || def.parent.kind !== 'const') return null
            if (flow.owner(def.node) !== ownerFn) return null
            const initNode = unwrap(def.node.init)
            if (!initNode) return null
            const path = patternPathToBinding(def.node.id, binding)
            if (!path) return null
            const nextSeen = new Set(seen).add(binding)
            const resolvedDefaults = new Map()
            for (const step of path) {
              if (step.kind !== 'default') continue
              const defaultAnalysis = analyzeRouteExpr(step.defaultNode, ownerFn, nextSeen)
              if (defaultAnalysis?.kind !== 'literal') return null
              resolvedDefaults.set(step, defaultAnalysis.key)
            }
            const hookKind =
              initNode.type === 'CallExpression' ? routeHookKind(initNode.callee) : null
            if (hookKind) {
              if (hookKind === 'tuple' && !(path[0]?.kind === 'index' && path[0].key === 0))
                return null
              if (
                hookKind === 'object' &&
                path.length > 0 &&
                path[0].kind !== 'prop' &&
                path[0].kind !== 'rest'
              )
                return null
              if (!isImmutableRouteBinding(binding, hookKind === 'tuple')) return null
              return { kind: 'route', key: JSON.stringify(['root', bindingId(binding)]) }
            }
            if (!isImmutableRouteBinding(binding, true)) return null
            const initAnalysis = analyzeRouteExpr(initNode, ownerFn, nextSeen)
            if (!initAnalysis) return null
            if (initAnalysis.kind === 'literal') return path.length === 0 ? initAnalysis : null
            let key = initAnalysis.key
            for (const step of path) {
              if (step.kind === 'prop')
                key = JSON.stringify(['mem', key, JSON.stringify(['lit', 'string', step.key])])
              else if (step.kind === 'index')
                key = JSON.stringify(['mem', key, JSON.stringify(['lit', 'number', step.key])])
              else if (step.kind === 'rest') key = JSON.stringify(['rest', bindingId(binding)])
              else if (step.kind === 'default')
                key = JSON.stringify(['def', key, resolvedDefaults.get(step)])
            }
            return { kind: 'route', key }
          }
          if (node.type === 'MemberExpression') {
            const obj = analyzeRouteExpr(node.object, ownerFn, seen)
            if (obj?.kind !== 'route') return null
            if (node.computed) {
              const prop = analyzeRouteExpr(node.property, ownerFn, seen)
              if (prop?.kind !== 'literal') return null
              return { kind: 'route', key: JSON.stringify(['mem', obj.key, prop.key]) }
            }
            return {
              kind: 'route',
              key: JSON.stringify([
                'mem',
                obj.key,
                JSON.stringify(['lit', 'string', node.property.name]),
              ]),
            }
          }
          if (node.type === 'LogicalExpression' && ['??', '||'].includes(node.operator)) {
            const left = analyzeRouteExpr(node.left, ownerFn, seen)
            const right = analyzeRouteExpr(node.right, ownerFn, seen)
            if (!left || !right) return null
            return {
              kind: left.kind === 'route' || right.kind === 'route' ? 'route' : 'literal',
              key: JSON.stringify(['log', node.operator, left.key, right.key]),
            }
          }
          if (node.type === 'CallExpression') {
            const callee = unwrap(node.callee)
            if (callee?.type !== 'MemberExpression') return null
            const name = member(callee)
            if (name === 'trim') {
              if (node.arguments.length !== 0) return null
              const obj = analyzeRouteExpr(callee.object, ownerFn, seen)
              if (obj?.kind !== 'route') return null
              return { kind: 'route', key: JSON.stringify(['call', obj.key, 'trim', []]) }
            }
            if (ROUTE_READ_METHODS.has(name)) {
              const obj = analyzeRouteExpr(callee.object, ownerFn, seen)
              if (obj?.kind !== 'route') return null
              const argKeys = []
              for (const arg of node.arguments) {
                if (arg.type === 'SpreadElement') return null
                const argAnalysis = analyzeRouteExpr(arg, ownerFn, seen)
                if (argAnalysis?.kind !== 'literal') return null
                argKeys.push(argAnalysis.key)
              }
              return { kind: 'route', key: JSON.stringify(['call', obj.key, name, argKeys]) }
            }
            return null
          }
          if (node.type === 'NewExpression') {
            const callee = unwrap(node.callee)
            if (
              callee?.type === 'Identifier' &&
              callee.name === 'URLSearchParams' &&
              !variable(callee)
            ) {
              if (node.arguments.length !== 1 || node.arguments[0].type === 'SpreadElement')
                return null
              const arg = analyzeRouteExpr(node.arguments[0], ownerFn, seen)
              if (arg?.kind !== 'route') return null
              return { kind: 'route', key: JSON.stringify(['urlSearchParams', arg.key]) }
            }
            return null
          }
          return null
        }
        const routeMirror = (write, field, effect) => {
          if (write.async || effect.fn.async || flow.owner(write.node) !== effect.fn) return false
          const deps = unwrap(effect.node.arguments[1])
          if (!deps || deps.type !== 'ArrayExpression' || deps.elements.length === 0) return false
          let hasRouteDep = false
          for (const element of deps.elements) {
            if (!element || element.type === 'SpreadElement') return false
            if (variable(element) === field.state.setter) continue
            const dep = analyzeRouteExpr(element, field.state.owner)
            if (dep?.kind !== 'route') return false
            hasRouteDep = true
          }
          if (!hasRouteDep) return false
          const initial = initialExpr(field.state.initial)
          if (!initial) return false
          const initialRoute = analyzeRouteExpr(initial, field.state.owner)
          const writeRoute = analyzeRouteExpr(write.argument, field.state.owner)
          return (
            initialRoute?.kind === 'route' &&
            writeRoute?.kind === 'route' &&
            initialRoute.key === writeRoute.key
          )
        }
        const guardedUpdater = (argument, target) => {
          const fn = callback(argument)
          if (!fn || fn.params[0]?.type !== 'Identifier') return false
          const previous = variable(fn.params[0])
          const safeValue = (value) => {
            value = unwrap(value)
            if (variable(value) === previous || guarded(value, fn, target, false)) return true
            return (
              value?.type === 'ConditionalExpression' &&
              safeValue(value.consequent) &&
              safeValue(value.alternate)
            )
          }
          if (fn.body.type !== 'BlockStatement') return safeValue(fn.body)
          let returns = 0
          let safe = true
          walk(
            fn.body,
            (part) => {
              if (part.type === 'ReturnStatement') {
                returns++
                if (!safeValue(part.argument)) safe = false
              }
            },
            (part) => !flow.isFunction(part),
          )
          return returns > 0 && safe
        }
        const guardedFill = (write, effect, target) => {
          let boundary = effect.fn
          for (
            let parent = write.node.parent;
            parent && parent !== effect.fn;
            parent = parent.parent
          ) {
            if (
              flow.isFunction(parent) &&
              ((parent.async && parent === write.group) ||
                (parent.parent?.type === 'CallExpression' &&
                  ['then', 'catch', 'finally'].includes(member(parent.parent.callee))))
            ) {
              boundary = parent
              break
            }
          }
          let lastAwait = -1
          walk(
            boundary.body,
            (part) => {
              if (part.type === 'AwaitExpression' && part.range[0] < write.node.range[1])
                lastAwait = Math.max(lastAwait, part.range[1])
            },
            (part) => !flow.isFunction(part),
          )
          return flow
            .conditions(write.node, boundary)
            .some(
              ([test, truth]) =>
                test.range[0] > lastAwait && flow.implies(test, truth, target, false),
            )
        }
        const replacedKeys = (argument) => {
          const fn = callback(argument)
          if (!fn || fn.params[0]?.type !== 'Identifier') return null
          const previous = variable(fn.params[0])
          const keys = (node) => {
            node = unwrap(node)
            if (variable(node) === previous) return new Set()
            if (node?.type === 'ConditionalExpression') {
              const yes = keys(node.consequent),
                no = keys(node.alternate)
              return yes && no ? new Set([...yes, ...no]) : null
            }
            if (
              node?.type !== 'ObjectExpression' ||
              node.properties[0]?.type !== 'SpreadElement' ||
              variable(node.properties[0].argument) !== previous
            )
              return null
            const result = new Set()
            for (const prop of node.properties.slice(1)) {
              if (prop.type !== 'Property' || (prop.computed && prop.key.type !== 'Literal'))
                return null
              result.add(String(prop.key.name ?? prop.key.value))
            }
            return result
          }
          if (fn.body.type !== 'BlockStatement') return keys(fn.body)
          const returns = []
          walk(
            fn.body,
            (node) => {
              if (node.type === 'ReturnStatement') returns.push(keys(node.argument))
            },
            (node) => !flow.isFunction(node),
          )
          return returns.length && returns.every(Boolean)
            ? new Set(returns.flatMap((value) => [...value]))
            : null
        }
        const fieldKey = (field) => {
          let value = unwrap(field.value)
          if (value?.type === 'LogicalExpression' && value.operator === '??')
            value = unwrap(value.left)
          let key = null
          while (value?.type === 'MemberExpression') {
            key = member(value)
            value = unwrap(value.object)
          }
          return key == null ? null : String(key)
        }
        for (const effect of effects)
          for (const write of effect.writes) {
            if (!write.argument || ['Literal', 'ArrayExpression'].includes(write.argument.type))
              continue
            const editable = fields.filter((field) => field.state === write.state)
            if (!editable.length) continue
            const replaced = replacedKeys(write.argument)
            const aggregate = defaultedAggregate(write.state, editable)
            let skippedInitialFill = false
            let partialConflict = null
            const safe = editable.every((field) => {
              if (replaced && fieldKey(field) !== null && !replaced.has(fieldKey(field)))
                return true
              if (unavailable(field)) return true
              // The write that first creates a nullable record also fills every
              // field mounted/disabled on that same state. There is no earlier draft.
              if (
                write.state.initial?.type === 'Literal' &&
                write.state.initial.value === null &&
                unavailable(field, (node) => variable(node) === write.state.value, true)
              )
                return true
              if (livePreference(write, field)) return true
              if (routeMirror(write, field, effect)) return true
              const { complete, partial } = inspectDirtyGuards(field)
              const guardApplies = (guard) =>
                (guard.ref || !write.async) &&
                (guardedFill(write, effect, guard.target) ||
                  guardedUpdater(write.argument, guard.target))
              const dirty = complete.some(guardApplies)
              if (dirty && !aggregate) return true
              if (dirty && aggregate) skippedInitialFill = true
              // An explicit request cycle owns its unavailable UI through completion.
              // It is distinct from merely observing that query.data has arrived.
              if (
                write.async &&
                effect.writes.some(
                  (mark) =>
                    mark.group === write.group &&
                    mark.argument?.value === false &&
                    mark.state.initial?.value === true &&
                    unavailable(field, (node) => variable(node) === mark.state.value, false),
                )
              )
                return true
              // Filling once is safe only if that same completion state controls editability
              // AND prevents later fills. Query readiness alone is before, not after, the fill.
              const settledOnce =
                !write.async &&
                effect.writes.some(
                  (mark) =>
                    mark.argument?.value === true &&
                    mark.state.initial?.value === false &&
                    guarded(
                      write.node,
                      effect.fn,
                      (node) => variable(node) === mark.state.value,
                      false,
                    ) &&
                    unavailable(field, (node) => variable(node) === mark.state.value, true),
                )
              if (settledOnce) return true
              if (!aggregate && !partialConflict) {
                const candidate = partial.find((entry) => guardApplies(entry.guard))
                if (candidate) {
                  partialConflict = {
                    guard: candidate.guard,
                    missing: candidate.missing,
                    owner: field.state.owner,
                    setterName: field.state.setter.name,
                  }
                }
              }
              return false
            })
            if (!safe) {
              const detail = partialConflict
                ? ` Dirty guard \`${partialConflict.guard.label}\` is missing from ${partialConflict.missing
                    .map((mutation) =>
                      describeMutation(mutation, partialConflict.owner, partialConflict.setterName),
                    )
                    .join(', ')}; ${
                    partialConflict.missing.length === 1
                      ? 'update that callback'
                      : 'update those callbacks'
                  } instead of deleting a reset.`
                : ''
              context.report({
                node: write.node,
                messageId: skippedInitialFill ? 'unfilled' : 'overwrite',
                ...(skippedInitialFill ? {} : { data: { detail } }),
              })
            }
          }
      },
    }
  },
}
