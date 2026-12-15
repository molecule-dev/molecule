<script lang="ts">
  import {
    JobListingRow,
    JobListingRowActions,
    JobListingRowBody,
    JobListingRowTitle,
  } from '../components.js'

  interface Props {
    open: () => void
    apply: () => void
  }

  let { open, apply }: Props = $props()
</script>

<JobListingRow onClick={open}>
  <JobListingRowBody>
    <JobListingRowTitle className="custom-title" dataMolId="listing-title"
      >Senior Engineer</JobListingRowTitle
    >
  </JobListingRowBody>
  <JobListingRowActions dataMolId="listing-actions">
    <button type="button" onclick={apply}>Apply</button>
  </JobListingRowActions>
</JobListingRow>
