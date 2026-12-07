/**
 * How Tailwind is told the document's colour mode.
 *
 * @remarks
 * The molecule theme's own `dark` variant reads `data-mol-mode`, which the theme bond sets on the
 * root. An app that defines the variant the usual Tailwind way instead reads a `dark` class there,
 * so the mode is marked with that class too. A theme names no class: it calls `applyMode` of
 * `@molecule/app-styling`, and this is the marker that answers. It is registered when this
 * package is loaded, as the class map is; `@molecule/app-styling-tailwind` registers the same one.
 *
 * @module
 */

import { setModeMarker } from '@molecule/app-styling'

setModeMarker((root, mode) => {
  root.classList.toggle('dark', mode === 'dark')
  root.classList.toggle('light', mode === 'light')
})
