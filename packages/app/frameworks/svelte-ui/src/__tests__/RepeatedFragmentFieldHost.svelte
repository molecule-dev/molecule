<script lang="ts">
  import FormField from '../components/FormField.svelte'
</script>

{#each ['First', 'Second'] as label (label)}
  <FormField name="item" {label} error={`${label} required`}>
    {#if true}
      <div>
        <input name="item" />
      </div>
    {/if}
  </FormField>
{/each}
