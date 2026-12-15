import { createContext, type JSX, type ReactNode, useContext, useId } from 'react'

import { slot } from '@molecule/app-react/render'
import { getClassMap } from '@molecule/app-ui'
import { Box, Pressable, Text } from '@molecule/app-ui-react/elements'

/** Props for {@link JobListingRow}. */
export interface JobListingRowProps {
  title?: ReactNode
  /** Content placed after the listing fields. */
  children?: ReactNode
  /** Company / employer display. */
  company?: ReactNode
  /** Location string ("Remote · US" / "London, UK"). */
  location?: ReactNode
  /** Employment type ("Full-time", "Contract", "Internship"). */
  type?: ReactNode
  /** Salary range display ("$80k–$120k"). */
  salary?: ReactNode
  /** Posted-at relative or absolute display. */
  postedAt?: ReactNode
  /** Optional company logo / icon. */
  leading?: ReactNode
  /** Optional right-side actions (Save, Apply). */
  actions?: ReactNode
  /** Tags / chips (Remote, React, Hybrid). */
  tags?: ReactNode
  /**
   * Activates the row: while it is set, an empty, transparent native button
   * covers the whole row and calls this on click — the whole row is the click
   * target, and Enter / Space activate the button natively. The row is named
   * by the title (the `<h3>` itself takes the id the button points at with
   * `aria-labelledby`); the `actions` and `tags` slots sit above the button
   * and keep their own clicks.
   */
  onClick?: () => void
  /** Accessible name of the open button when using custom content. */
  ariaLabel?: string
  /** Extra classes. */
  className?: string
}

/**
 * Job-board row — title + company + location + type + salary + posted
 * date with optional tags and right-side actions. Pass `onClick` to make the
 * whole row clickable through a transparent native button over it.
 * @param props - Component props (see {@link JobListingRowProps}).
 */
export function JobListingRow({
  title,
  company: companyProp,
  location,
  type,
  salary,
  postedAt,
  leading: leadingProp,
  actions: actionsProp,
  tags: tagsProp,
  onClick,
  ariaLabel,
  children,
  className,
}: JobListingRowProps): JSX.Element {
  const company = slot(companyProp)
  const leading = slot(leadingProp)
  const actions = slot(actionsProp)
  const tags = slot(tagsProp)
  const cm = getClassMap()
  // The row's accessible name lives on the title: the open button points at
  // the `<h3>` with aria-labelledby, so the row reads as its title.
  const nameId = useId()
  const composedTitleId = `${nameId}-composed`
  const hasChildren = slot(children) !== undefined
  const showTitle = !hasChildren || slot(title) !== undefined
  const showMeta = !hasChildren || Boolean(location || type || salary || postedAt)
  const contentId = onClick && !showTitle ? `${nameId}-content` : undefined
  // The row's open control: an empty, transparent native button covering the
  // whole row (Enter / Space activate it natively), a SIBLING of the slot
  // wrappers rather than their parent, so the raised slots stay reachable
  // controls and keep their own clicks.
  const openButton = onClick ? (
    <Pressable
      as="button"
      type="button"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel === undefined ? (showTitle ? nameId : contentId) : undefined}
      data-mol-id="job-listing-row-open"
      onClick={() => onClick()}
      /* mol-bespoke-button: the whole row is the hit area, not a CTA — an
         empty, transparent button over the row; the inline background/border/
         padding are native resets. */
      className={cm.cn(cm.position('absolute'), cm.inset0, cm.cursorPointer)}
      style={{ padding: 0 }}
      webStyle={{ background: 'transparent', border: 'none' }}
    />
  ) : null
  return (
    <JobListingRowContext.Provider value={{ clickable: Boolean(onClick), composedTitleId }}>
      <Box
        as="div"
        id={contentId}
        className={cm.cn(
          cm.flex({ align: 'start', gap: 'md' }),
          cm.sp('p', 3),
          onClick ? cm.position('relative') : undefined,
          className,
        )}
      >
        {openButton}
        {leading && <JobListingRowLeading>{leading}</JobListingRowLeading>}
        {(showTitle || company || showMeta || tags) && (
          <JobListingRowBody>
            {showTitle && (
              <Text
                as="h3"
                id={nameId}
                className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'))}
              >
                {title}
              </Text>
            )}
            {company && <JobListingRowCompany>{company}</JobListingRowCompany>}
            {showMeta && (
              <JobListingRowMeta>
                {location && <JobListingRowLocation>{location}</JobListingRowLocation>}
                {type && <JobListingRowType>{type}</JobListingRowType>}
                {salary && <JobListingRowSalary>{salary}</JobListingRowSalary>}
                {postedAt && <JobListingRowPostedAt>{postedAt}</JobListingRowPostedAt>}
              </JobListingRowMeta>
            )}
            {tags && <JobListingRowTags>{tags}</JobListingRowTags>}
          </JobListingRowBody>
        )}
        {actions && <JobListingRowActions>{actions}</JobListingRowActions>}
        {children}
      </Box>
    </JobListingRowContext.Provider>
  )
}

const JobListingRowContext = createContext<{ clickable: boolean; composedTitleId: string } | null>(
  null,
)

interface RegionProps {
  /** Content of the listing region. */
  children?: ReactNode
  /** Extra classes on the region. */
  className?: string
  /** Selector identifier for the region. */
  dataMolId?: string
}

/** Props for {@link JobListingRowLeading}. */
export interface JobListingRowLeadingProps extends RegionProps {}
/** Props for {@link JobListingRowBody}. */
export interface JobListingRowBodyProps extends RegionProps {}
/** Props for {@link JobListingRowTitle}. */
export interface JobListingRowTitleProps extends RegionProps {}
/** Props for {@link JobListingRowCompany}. */
export interface JobListingRowCompanyProps extends RegionProps {}
/** Props for {@link JobListingRowMeta}. */
export interface JobListingRowMetaProps extends RegionProps {}
/** Props for {@link JobListingRowLocation}. */
export interface JobListingRowLocationProps extends RegionProps {}
/** Props for {@link JobListingRowType}. */
export interface JobListingRowTypeProps extends RegionProps {}
/** Props for {@link JobListingRowSalary}. */
export interface JobListingRowSalaryProps extends RegionProps {}
/** Props for {@link JobListingRowPostedAt}. */
export interface JobListingRowPostedAtProps extends RegionProps {}
/** Props for {@link JobListingRowTags}. */
export interface JobListingRowTagsProps extends RegionProps {}
/** Props for {@link JobListingRowActions}. */
export interface JobListingRowActionsProps extends RegionProps {}

/** Leading logo or icon for a job listing. */
export function JobListingRowLeading({
  children,
  className,
  dataMolId,
}: JobListingRowLeadingProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.shrink0, className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Vertical content stack for a job listing. */
export function JobListingRowBody({
  children,
  className,
  dataMolId,
}: JobListingRowBodyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="div" className={cm.cn(cm.flex1, cm.stack(1), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Job title heading and the default accessible name of a composed row. */
export function JobListingRowTitle({
  children,
  className,
  dataMolId,
}: JobListingRowTitleProps): JSX.Element {
  const cm = getClassMap()
  const row = useContext(JobListingRowContext)
  return (
    <Text
      as="h3"
      id={row?.clickable ? row.composedTitleId : undefined}
      className={cm.cn(cm.textSize('base'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Text>
  )
}

/** Employer display for a job listing. */
export function JobListingRowCompany({
  children,
  className,
  dataMolId,
}: JobListingRowCompanyProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('sm'), className)} data-mol-id={dataMolId}>
      {children}
    </Box>
  )
}

/** Wrapping row for job listing metadata. */
export function JobListingRowMeta({
  children,
  className,
  dataMolId,
}: JobListingRowMetaProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="div"
      className={cm.cn(cm.flex({ align: 'center', gap: 'sm', wrap: 'wrap' }), className)}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}

/** Location for a job listing. */
export function JobListingRowLocation({
  children,
  className,
  dataMolId,
}: JobListingRowLocationProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      📍 {children}
    </Box>
  )
}

/** Employment type for a job listing. */
export function JobListingRowType({
  children,
  className,
  dataMolId,
}: JobListingRowTypeProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box as="span" className={cm.cn(cm.textSize('xs'), className)} data-mol-id={dataMolId}>
      · {children}
    </Box>
  )
}

/** Salary range for a job listing. */
export function JobListingRowSalary({
  children,
  className,
  dataMolId,
}: JobListingRowSalaryProps): JSX.Element {
  const cm = getClassMap()
  return (
    <Box
      as="span"
      className={cm.cn(cm.textSize('xs'), cm.fontWeight('semibold'), className)}
      data-mol-id={dataMolId}
    >
      · {children}
    </Box>
  )
}

/** Posted date for a job listing. */
export function JobListingRowPostedAt(props: JobListingRowPostedAtProps): JSX.Element {
  return <JobListingRowType {...props} />
}

/** Tags and chips for a job listing. */
export function JobListingRowTags({
  children,
  className,
  dataMolId,
}: JobListingRowTagsProps): JSX.Element {
  const cm = getClassMap()
  const row = useContext(JobListingRowContext)
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'xs', wrap: 'wrap' }),
        row?.clickable ? cm.position('relative') : undefined,
        className,
      )}
      data-mol-id={dataMolId}
      webStyle={{ alignSelf: 'flex-start' }}
    >
      {children}
    </Box>
  )
}

/** Action controls for a job listing. */
export function JobListingRowActions({
  children,
  className,
  dataMolId,
}: JobListingRowActionsProps): JSX.Element {
  const cm = getClassMap()
  const row = useContext(JobListingRowContext)
  return (
    <Box
      as="div"
      className={cm.cn(
        cm.flex({ align: 'center', gap: 'sm' }),
        cm.shrink0,
        row?.clickable ? cm.position('relative') : undefined,
        className,
      )}
      data-mol-id={dataMolId}
    >
      {children}
    </Box>
  )
}
