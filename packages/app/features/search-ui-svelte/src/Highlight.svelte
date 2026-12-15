<!--
  Highlight: the Svelte counterpart of `@molecule/app-search-ui-react`'s
  `Highlight` — text with the matched terms marked, each term marked where it
  starts a word, case-insensitively, through the ClassMap's `resultMark`.
-->
<script lang="ts">
  import { highlightMatches } from '@molecule/app-client-search'
  import { getClassMap } from '@molecule/app-ui'

  import type { HighlightProps } from './types.js'

  let { text, terms, as = 'mark', children, className }: HighlightProps = $props()

  const cm = $derived(getClassMap())
  const markClass = $derived(cm.cn(cm.resultMark, className))
  const segments = $derived(highlightMatches(text, terms))
</script>

{#each segments as seg, i (i)}{#if seg.hit}{#if as === 'span'}<span class={markClass}
        >{seg.text}</span
      >{:else}<mark class={markClass}>{seg.text}</mark
      >{/if}{:else}{seg.text}{/if}{/each}{#if typeof children === 'function'}{@render children?.()}{:else if children != null}{children}{/if}
