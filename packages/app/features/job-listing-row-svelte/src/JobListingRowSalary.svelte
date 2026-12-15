<!-- Salary range for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowSalaryProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowSalaryProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="span"
  baseClass={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}
  prefix="· "
  {children}
  {className}
  {dataMolId}
/>
