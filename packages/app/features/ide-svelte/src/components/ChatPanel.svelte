<!-- A project loads the conversation. A host can also compose the styled panel on its own. -->
<script module lang="ts">
  import type * as types from '../props.js'

  /** The public panel props. */
  export type ChatPanelProps = types.ChatPanelProps
</script>

<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import ProjectChatPanel from './chat-panel/ProjectChatPanel.svelte'

  let { children, className, projectId, ...props }: ChatPanelProps = $props()
  const cm = getClassMap()
</script>

<div class={cm.cn(cm.flex({ direction: 'col' }), cm.h('full'), cm.surface, cm.borderR, className)}>
  {#if projectId != null}
    <ProjectChatPanel {...props} {projectId} {children} />
  {:else if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
