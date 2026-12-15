<!-- Wrapping row for job listing metadata. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowMetaProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowMetaProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="div"
  baseClass={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }))}
  {children}
  {className}
  {dataMolId}
/>
