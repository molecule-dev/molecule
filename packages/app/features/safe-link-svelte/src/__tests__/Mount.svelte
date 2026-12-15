<!--
  Test mount wrapper for the SafeLink unit tests: provides the molecule
  context with a memory router seeded at `route`, then renders `SafeLink` with
  text or snippet children, the same content the React suite renders.
-->
<script lang="ts">
  import { type Snippet, untrack } from 'svelte'

  import { createMemoryRouter } from '@molecule/app-routing'
  import { setMoleculeContext } from '@molecule/app-svelte'

  import SafeLink from '../SafeLink.svelte'

  let {
    route,
    to,
    className,
    text,
    children,
  }: { route: string; to: string; className?: string; text?: string; children?: Snippet } = $props()

  // The router is fixed for the wrapper's lifetime (one mount per test), so
  // the initial route value is read untracked on purpose.
  setMoleculeContext({
    router: createMemoryRouter({ initialEntries: [untrack(() => route)] }),
  })
</script>

<SafeLink {to} {className}
  >{#if children}{@render children?.()}{:else}{text}{/if}</SafeLink
>
