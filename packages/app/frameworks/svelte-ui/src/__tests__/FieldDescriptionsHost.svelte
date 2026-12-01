<script lang="ts">
  import FormField from '../components/FormField.svelte'
  import Input from '../components/Input.svelte'
  import Select from '../components/Select.svelte'
  import Textarea from '../components/Textarea.svelte'

  let {
    control,
    error,
  }: {
    control: 'Input' | 'Textarea' | 'Select'
    error?: string
  } = $props()
</script>

<span id="external">Policy</span>
<FormField label="Account" {error} hint="From the wrapper">
  {#if control === 'Input'}
    <Input
      name="account"
      error={error ? 'From the control' : undefined}
      hint="Control hint"
      aria-describedby="external"
      aria-invalid={false}
    />
  {:else if control === 'Textarea'}
    <Textarea
      name="account"
      error={error ? 'From the control' : undefined}
      hint="Control hint"
      aria-describedby="external"
      aria-invalid={false}
    />
  {:else}
    <Select
      name="account"
      error={error ? 'From the control' : undefined}
      hint="Control hint"
      aria-describedby="external"
      aria-invalid={false}
      options={[]}
    />
  {/if}
</FormField>
