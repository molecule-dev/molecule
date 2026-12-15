<!-- Tags and chips for a job listing. -->
<script lang="ts">
  import { getClassMap } from '@molecule/app-ui'

  import JobListingRowRegion from './JobListingRowRegion.svelte'
  import type { JobListingRowTagsProps } from './types.js'

  let { children, className, dataMolId }: JobListingRowTagsProps = $props()
  const cm = $derived(getClassMap())
</script>

<JobListingRowRegion
  tag="div"
  baseClass={cm.cn(cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }))}
  aboveOverlay
  alignStart
  {children}
  {className}
  {dataMolId}
/>
