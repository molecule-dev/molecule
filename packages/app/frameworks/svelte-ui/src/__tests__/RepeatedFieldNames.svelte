<script lang="ts">
  import FormField from '../components/FormField.svelte'
  import Input from '../components/Input.svelte'
</script>

{#each ['First email', 'Second email'] as label (label)}
  <form>
    <FormField {label} hint={label}><Input name="email" /></FormField>
  </form>
{/each}
<form><label for="contact">Other email</label><Input name="contact" /></form>
