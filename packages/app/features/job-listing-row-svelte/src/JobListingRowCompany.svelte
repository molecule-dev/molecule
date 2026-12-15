<!-- Employer display for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowCompanyProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowCompanyProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="span"
  baseClass={cm.cn(cm.textSize('sm'))}
  {children}
  {className}
  {dataMolId}
/>
