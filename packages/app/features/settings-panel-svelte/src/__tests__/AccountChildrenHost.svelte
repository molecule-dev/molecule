<!--
  Host mounting `<AccountSection>` with custom children rendered after the fields.
-->
<script lang="ts">
  import { AccountSection } from '../index.js'
  import type { AccountSectionProps } from '../types.js'

  const props: AccountSectionProps = $props()
</script>

<AccountSection {...props}>
  <div data-testid="phone-row">Phone verification</div>
</AccountSection>
