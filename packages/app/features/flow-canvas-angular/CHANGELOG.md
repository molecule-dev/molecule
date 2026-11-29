# @molecule/app-flow-canvas-angular

## 1.2.0

### Minor Changes

- Pinch to zoom the Flow canvas and connect nodes by releasing over their painted ports under pointer capture.

### Patch Changes

- Accepts the next major version of the framework binding.
- Updated dependencies
- Updated dependencies
  - @molecule/app-pointer-events-dom@1.3.0
  - @molecule/app-canvas-logic@1.1.0

## 1.1.2

### Patch Changes

- A node prop that renders nothing, such as an empty string or an empty list, leaves out the element around it, as the React component does.

## 1.1.1

### Patch Changes

- Wrappers, empty states and slots that depend on projected content now update in the same render pass as that content.

## 1.1.0

### Minor Changes

- Add the Vue, Solid, Svelte and Angular counterparts of `@molecule/app-flow-canvas-react`: the same exports and props, rendering the same DOM.
