<!--
  Provider for AI chat, as @molecule/app-react's ChatProvider.
-->
<script lang="ts">
  import type { ChatProviderProps } from '../chat-types.js'
  import ChatScope from './ChatScope.svelte'

  let { provider, children }: ChatProviderProps = $props()
</script>

{#key provider}
  <ChatScope {provider}>
    {@render children?.()}
  </ChatScope>
{/key}
