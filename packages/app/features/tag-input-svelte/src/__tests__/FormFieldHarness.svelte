<!--
  Test harness wrapping `<TagInput>` inside `<FormField>` to verify automatic
  `id`, `aria-describedby`, and `aria-invalid` wiring.
-->
<script lang="ts">
  import { FormField } from '@molecule/app-ui-svelte'

  import TagInput from '../TagInput.svelte'

  let {
    label,
    error,
    hint,
    ariaDescribedBy,
  }: {
    label?: string
    error?: string
    hint?: string
    ariaDescribedBy?: string
  } = $props()
</script>

<FormField {label} {error} {hint}>
  <TagInput value={[]} onChange={() => {}} aria-describedby={ariaDescribedBy} />
</FormField>
