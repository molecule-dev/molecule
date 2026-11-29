# @molecule/app-pointer-events-dom

## 1.3.0

### Minor Changes

- Let an explicitly marked assistive control share its direct pointer input with the enclosing drag surface.

### Patch Changes

- Deliver `pointermove` to descendant handlers before updating an enclosing drag host, and avoid duplicate move delivery when resuming drag after a pinch.

## 1.2.0

### Minor Changes

- Support focal wheel zoom and two-finger pinch on opt-in drag surfaces.

## 1.1.0

### Minor Changes

- Add shared mouse and pen hover routing and Ctrl-wheel zoom steps for DOM surfaces.

## 1.0.0

- Add a DOM pointer drag utility that shares press ownership, pointer capture, touch intent and cancellation across the React, Vue, Svelte, Solid and Angular UI kits.
