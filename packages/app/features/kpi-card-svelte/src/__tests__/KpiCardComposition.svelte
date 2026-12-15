<script lang="ts">
  import { KpiCard, KpiCardHeader, KpiCardTitle, KpiCardValue } from '../index.js'
</script>

<KpiCard className="custom-card">
  <KpiCardHeader className="custom-header" dataMolId="header">
    <KpiCardTitle upperLabel>Active users</KpiCardTitle>
  </KpiCardHeader>
  <KpiCardValue emphasizeValue>0</KpiCardValue>
</KpiCard>
