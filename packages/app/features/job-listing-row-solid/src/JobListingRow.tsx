import { type Component, createContext, createUniqueId, useContext } from 'solid-js'
import { Dynamic } from 'solid-js/web'

import { PresentWhileNode, rendersNode, ResolveNode, resolveNode } from '@molecule/app-solid'
import { getClassMap, type UIClassMap } from '@molecule/app-ui'

import type {
  JobListingRowActionsProps,
  JobListingRowBodyProps,
  JobListingRowCompanyProps,
  JobListingRowLeadingProps,
  JobListingRowLocationProps,
  JobListingRowMetaProps,
  JobListingRowPostedAtProps,
  JobListingRowProps,
  JobListingRowSalaryProps,
  JobListingRowTagsProps,
  JobListingRowTitleProps,
  JobListingRowTypeProps,
} from './types.js'

const rowContext = createContext<{ clickable: boolean; composedTitleId: string }>()

/** Job-board listing row with optional metadata, actions and custom children. */
export const JobListingRow: Component<JobListingRowProps> = (props) => {
  const cm = getClassMap()
  const nameId = createUniqueId()
  const composedTitleId = `${nameId}-composed`

  return (
    <rowContext.Provider
      value={{
        get clickable() {
          return Boolean(props.onClick)
        },
        composedTitleId,
      }}
    >
      <ResolveNode node={props.children}>
        {(children, hasChildren) => {
          const title = resolveNode(() => props.title)
          const company = resolveNode(() => props.company)
          const tags = resolveNode(() => props.tags)
          const showTitle = (): boolean => !hasChildren() || rendersNode(title())
          const showMeta = (): boolean =>
            !hasChildren() ||
            Boolean(props.location || props.type || props.salary || props.postedAt)
          const contentId = (): string | undefined =>
            props.onClick && !showTitle() ? `${nameId}-content` : undefined

          return (
            <Dynamic
              component="div"
              id={contentId()}
              class={cm.cn(
                cm.flex({ align: 'start', gap: 'md' }),
                cm.sp('p', 3),
                props.onClick ? cm.position('relative') : undefined,
                props.className,
              )}
            >
              {props.onClick ? (
                <Dynamic
                  component="button"
                  type="button"
                  aria-label={props.ariaLabel}
                  aria-labelledby={
                    props.ariaLabel === undefined ? (showTitle() ? nameId : contentId()) : undefined
                  }
                  data-mol-id="job-listing-row-open"
                  onClick={() => props.onClick?.()}
                  class={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
                  // mol-bespoke-button: the transparent button covers the row.
                  // Use the same values React serializes through CSSOM.
                  style={{ background: 'transparent', border: 'medium', padding: '0px' }}
                />
              ) : null}
              <PresentWhileNode node={props.leading}>
                {(leading) => <JobListingRowLeading>{leading()}</JobListingRowLeading>}
              </PresentWhileNode>
              {showTitle() || rendersNode(company()) || showMeta() || rendersNode(tags()) ? (
                <JobListingRowBody>
                  {showTitle() ? (
                    <Dynamic
                      component="h3"
                      id={nameId}
                      class={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
                    >
                      {title()}
                    </Dynamic>
                  ) : null}
                  {rendersNode(company()) ? (
                    <JobListingRowCompany>{company()}</JobListingRowCompany>
                  ) : null}
                  {showMeta() ? (
                    <JobListingRowMeta>
                      {props.location ? (
                        <JobListingRowLocation>{props.location}</JobListingRowLocation>
                      ) : null}
                      {props.type ? <JobListingRowType>{props.type}</JobListingRowType> : null}
                      {props.salary ? (
                        <JobListingRowSalary>{props.salary}</JobListingRowSalary>
                      ) : null}
                      {props.postedAt ? (
                        <JobListingRowPostedAt>{props.postedAt}</JobListingRowPostedAt>
                      ) : null}
                    </JobListingRowMeta>
                  ) : null}
                  {rendersNode(tags()) ? <JobListingRowTags>{tags()}</JobListingRowTags> : null}
                </JobListingRowBody>
              ) : null}
              <PresentWhileNode node={props.actions}>
                {(actions) => <JobListingRowActions>{actions()}</JobListingRowActions>}
              </PresentWhileNode>
              {children()}
            </Dynamic>
          )
        }}
      </ResolveNode>
    </rowContext.Provider>
  )
}

/** Renders a styled listing region. */
const ListingRowRegion: Component<
  JobListingRowLeadingProps & {
    tag: 'div' | 'span' | 'h3'
    classes: (cm: UIClassMap) => string
    prefix?: string
    aboveOverlay?: boolean
    alignStart?: boolean
  }
> = (props) => {
  const cm = getClassMap()
  const row = useContext(rowContext)
  return (
    <Dynamic
      component={props.tag}
      class={cm.cn(
        props.classes(cm),
        props.aboveOverlay && row?.clickable ? cm.position('relative') : undefined,
        props.className,
      )}
      id={props.tag === 'h3' && row?.clickable ? row.composedTitleId : undefined}
      data-mol-id={props.dataMolId}
      style={props.alignStart ? { 'align-self': 'flex-start' } : undefined}
    >
      {props.prefix}
      {props.children}
    </Dynamic>
  )
}

/** Leading logo or icon for a job listing. */
export const JobListingRowLeading: Component<JobListingRowLeadingProps> = (props) => (
  <ListingRowRegion
    tag="div"
    classes={(cm) => cm.cn(cm.shrink0)}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Vertical content stack for a job listing. */
export const JobListingRowBody: Component<JobListingRowBodyProps> = (props) => (
  <ListingRowRegion
    tag="div"
    classes={(cm) => cm.cn(cm.flex1, cm.stack(1))}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Job title heading and the default accessible name of a composed row. */
export const JobListingRowTitle: Component<JobListingRowTitleProps> = (props) => (
  <ListingRowRegion
    tag="h3"
    classes={(cm) => cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Employer display for a job listing. */
export const JobListingRowCompany: Component<JobListingRowCompanyProps> = (props) => (
  <ListingRowRegion
    tag="span"
    classes={(cm) => cm.cn(cm.textSize('sm'))}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Wrapping row for job listing metadata. */
export const JobListingRowMeta: Component<JobListingRowMetaProps> = (props) => (
  <ListingRowRegion
    tag="div"
    classes={(cm) => cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }))}
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Location for a job listing. */
export const JobListingRowLocation: Component<JobListingRowLocationProps> = (props) => (
  <ListingRowRegion
    tag="span"
    classes={(cm) => cm.cn(cm.textSize('xs'))}
    prefix="📍 "
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Employment type for a job listing. */
export const JobListingRowType: Component<JobListingRowTypeProps> = (props) => (
  <ListingRowRegion
    tag="span"
    classes={(cm) => cm.cn(cm.textSize('xs'))}
    prefix="· "
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Salary range for a job listing. */
export const JobListingRowSalary: Component<JobListingRowSalaryProps> = (props) => (
  <ListingRowRegion
    tag="span"
    classes={(cm) => cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'))}
    prefix="· "
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Posted date for a job listing. */
export const JobListingRowPostedAt: Component<JobListingRowPostedAtProps> = (props) => (
  <ListingRowRegion
    tag="span"
    classes={(cm) => cm.cn(cm.textSize('xs'))}
    prefix="· "
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Tags and chips for a job listing. */
export const JobListingRowTags: Component<JobListingRowTagsProps> = (props) => (
  <ListingRowRegion
    tag="div"
    classes={(cm) => cm.cn(cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }))}
    aboveOverlay
    alignStart
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)

/** Action controls for a job listing. */
export const JobListingRowActions: Component<JobListingRowActionsProps> = (props) => (
  <ListingRowRegion
    tag="div"
    classes={(cm) => cm.cn(cm.flex({ align: 'center', gap: 'sm' }), cm.shrink0)}
    aboveOverlay
    className={props.className}
    dataMolId={props.dataMolId}
  >
    {props.children}
  </ListingRowRegion>
)
