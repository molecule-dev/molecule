<script lang="ts">
  import type { Snippet } from 'svelte'

  let {
    to,
    class: className,
    children,
    ...rest
  }: {
    to: string
    class?: string
    children?: Snippet
    [key: string]: unknown
  } = $props()
</script>

<a href={to} class={className} {...rest}>{@render children?.()}</a>
