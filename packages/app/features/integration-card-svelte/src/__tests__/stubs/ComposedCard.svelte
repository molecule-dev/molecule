<script lang="ts">
  import {
    IntegrationCard,
    IntegrationCardActions,
    IntegrationCardBody,
    IntegrationCardDescription,
    IntegrationCardIcon,
    IntegrationCardTitle,
  } from '../../index.js'
</script>

<IntegrationCard className="card-style">
  <IntegrationCardIcon className="region-style" dataMolId="Icon">Icon</IntegrationCardIcon>
  <IntegrationCardBody className="region-style" dataMolId="Body">Body</IntegrationCardBody>
  <IntegrationCardTitle className="region-style" dataMolId="Title">Title</IntegrationCardTitle>
  <IntegrationCardDescription className="region-style" dataMolId="Description"
    >Description</IntegrationCardDescription
  >
  <IntegrationCardActions className="region-style" dataMolId="Actions"
    >Actions</IntegrationCardActions
  >
</IntegrationCard>
