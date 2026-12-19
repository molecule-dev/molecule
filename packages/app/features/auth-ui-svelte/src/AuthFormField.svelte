<!--
  AuthFormField: composable field wrapper matching the spacing rhythm of
  Molecule's auth forms (`cm.authField`).
-->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import type { AuthFormFieldProps } from './types.js'

  let { className, children }: AuthFormFieldProps = $props()

  const cm = $derived(getClassMap())
</script>

<div class={cm.cn(cm.authField, className)}>
  {#if typeof children === 'function'}{@render children?.()}{:else if children !== undefined && children !== null}{children}{/if}
</div>
