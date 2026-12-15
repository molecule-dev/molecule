<script lang="ts">
  import ProgressBar from '../ProgressBar.svelte'
  import ProgressCard from '../ProgressCard.svelte'
  import ProgressCardDescription from '../ProgressCardDescription.svelte'
  import ProgressCardFooter from '../ProgressCardFooter.svelte'
  import ProgressCardHeader from '../ProgressCardHeader.svelte'
  import ProgressCardHeading from '../ProgressCardHeading.svelte'
  import ProgressCardTitle from '../ProgressCardTitle.svelte'
  import ProgressCardValue from '../ProgressCardValue.svelte'
</script>

<ProgressCard>
  <ProgressCardHeader className="hdr-cls" dataMolId="pc-hdr">
    <ProgressCardHeading className="hdg-cls" dataMolId="pc-hdg">
      <ProgressCardTitle id="t1" className="ttl-cls" dataMolId="pc-ttl">Quota</ProgressCardTitle>
      <ProgressCardDescription id="d1" className="dsc-cls" dataMolId="pc-dsc"
        >Used space</ProgressCardDescription
      >
    </ProgressCardHeading>
    <ProgressCardValue className="val-cls" dataMolId="pc-val">75%</ProgressCardValue>
  </ProgressCardHeader>
  <ProgressBar value={75} labelledBy="t1" describedBy="d1" />
  <ProgressCardFooter className="ftr-cls" dataMolId="pc-ftr">Resets monthly</ProgressCardFooter>
</ProgressCard>
