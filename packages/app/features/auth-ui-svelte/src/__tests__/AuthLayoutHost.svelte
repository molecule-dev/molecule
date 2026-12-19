<script lang="ts">
  import AuthFormField from '../AuthFormField.svelte'
  import AuthPageLayout from '../AuthPageLayout.svelte'

  let {
    heading,
    showHeading = false,
    subheading,
    className,
    wrapperClassName,
    dataMolId,
  }: {
    heading?: string
    showHeading?: boolean
    subheading?: string
    className?: string
    wrapperClassName?: string
    dataMolId?: string
  } = $props()
</script>

<AuthPageLayout {heading} {showHeading} {subheading} {className} {wrapperClassName} {dataMolId}>
  <AuthFormField className="field-extra">
    <span>Custom field</span>
  </AuthFormField>
</AuthPageLayout>
