<script lang="ts">
  import { untrack } from 'svelte'

  import { setChatContext } from '../chat-context.js'
  import type { ChatProviderProps } from '../chat-types.js'

  let { provider, children }: ChatProviderProps = $props()

  // ChatProvider re-creates this scope when the provider changes.
  untrack(() => setChatContext(provider))
</script>

{@render children?.()}
