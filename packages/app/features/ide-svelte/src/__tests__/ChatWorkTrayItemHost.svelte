<!--
  Test host for ChatWorkTrayItem: renders ChatWorkTrayItem either standalone or
  composed inside ChatPanel with the Svelte contexts ChatPanel expects.
-->
<script lang="ts">
  import { untrack } from 'svelte'
  import type { Writable } from 'svelte/store'

  import type { ChatProvider } from '@molecule/app-ai-chat'
  import type { HttpClient } from '@molecule/app-http'
  import { setHttpContext, setThemeContext } from '@molecule/app-svelte'
  import { setChatContext } from '@molecule/app-svelte/chat'
  import type { ThemeProvider } from '@molecule/app-theme'

  import ChatPanel from '../components/ChatPanel.svelte'
  import ChatWorkTrayItem from '../components/ChatWorkTrayItem.svelte'

  let {
    mode,
    http,
    chat,
    theme,
    showItem,
    className,
    label,
  }: {
    mode: 'standalone' | 'panel'
    http: HttpClient
    chat: ChatProvider
    theme: ThemeProvider
    showItem: Writable<boolean>
    className?: string
    label: string
  } = $props()

  untrack(() => {
    setHttpContext(http)
    setChatContext(chat)
    setThemeContext(theme)
  })
</script>

{#if mode === 'standalone'}
  <ChatWorkTrayItem {className}><button type="button">{label}</button></ChatWorkTrayItem>
{:else}
  <ChatPanel projectId="proj-tray">
    {#if $showItem}
      <ChatWorkTrayItem {className}><button type="button">{label}</button></ChatWorkTrayItem>
    {/if}
  </ChatPanel>
{/if}
