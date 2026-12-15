<script lang="ts">
  import RelatedItemsCard from '../RelatedItemsCard.svelte'
  import RelatedItemsCardActions from '../RelatedItemsCardActions.svelte'
  import RelatedItemsCardEmpty from '../RelatedItemsCardEmpty.svelte'
  import RelatedItemsCardHeader from '../RelatedItemsCardHeader.svelte'
  import RelatedItemsCardHeading from '../RelatedItemsCardHeading.svelte'
  import RelatedItemsCardItem from '../RelatedItemsCardItem.svelte'
  import RelatedItemsCardList from '../RelatedItemsCardList.svelte'
  import RelatedItemsCardTitle from '../RelatedItemsCardTitle.svelte'
</script>

<RelatedItemsCard>
  <RelatedItemsCardHeader className="hdr-cls" dataMolId="ric-hdr">
    <RelatedItemsCardHeading className="hdg-cls" dataMolId="ric-hdg">
      <RelatedItemsCardTitle className="ttl-cls" dataMolId="ric-ttl">Deals</RelatedItemsCardTitle>
    </RelatedItemsCardHeading>
    <RelatedItemsCardActions className="act-cls" dataMolId="ric-act">Add</RelatedItemsCardActions>
  </RelatedItemsCardHeader>
  <RelatedItemsCardList className="lst-cls" dataMolId="ric-lst">
    <RelatedItemsCardItem className="itm-cls" dataMolId="ric-itm">Deal A</RelatedItemsCardItem>
  </RelatedItemsCardList>
  <RelatedItemsCardEmpty className="emp-cls" dataMolId="ric-emp">None</RelatedItemsCardEmpty>
</RelatedItemsCard>
