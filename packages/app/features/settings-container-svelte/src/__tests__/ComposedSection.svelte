<!--
  Test harness composing `SettingsSection` with its compound sub-components.
-->
<script lang="ts">
  import SettingsSection from '../SettingsSection.svelte'
  import SettingsSectionDescription from '../SettingsSectionDescription.svelte'
  import SettingsSectionFooter from '../SettingsSectionFooter.svelte'
  import SettingsSectionHeader from '../SettingsSectionHeader.svelte'
  import SettingsSectionTitle from '../SettingsSectionTitle.svelte'
</script>

<SettingsSection className="composed-sec" dataMolId="composed-x">
  <SettingsSectionHeader className="hdr-cls" dataMolId="hdr-id">
    <SettingsSectionTitle className="ttl-cls" dataMolId="ttl-id">API Keys</SettingsSectionTitle>
    <SettingsSectionDescription className="dsc-cls" dataMolId="dsc-id">
      Manage workspace keys.
    </SettingsSectionDescription>
  </SettingsSectionHeader>
  <div data-body="">Body content</div>
  <SettingsSectionFooter className="ftr-cls" dataMolId="ftr-id">
    <button type="button" data-save="">Save</button>
  </SettingsSectionFooter>
</SettingsSection>
