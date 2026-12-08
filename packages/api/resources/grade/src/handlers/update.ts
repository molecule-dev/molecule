import { findById, updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'

import { isGradeAdmin } from '../authorizers/index.js'
import { resolveLetter, toPercent } from '../scale.js'
import type { Grade, UpdateGradeInput } from '../types.js'
import { withGradeWrite } from '../write-lock.js'

/**
 * Updates a grade by ID. Only `scorePoints`, `maxPoints`, and `comment`
 * can be amended. If a `scale` is supplied the letter is recomputed
 * against the new (or existing) score.
 *
 * Restricted to a grade-management authority (instructor/registrar/admin) and
 * enforced here (not merely via route middleware): the row's `userId` is the
 * student*, never the actor permitted to amend the grade, so a non-admin caller
 * is rejected (401 when unauthenticated, 403 otherwise) before anything is read
 * or written — defense-in-depth that does not depend on the `requireAdmin` route
 * middleware being wired, and that prevents a student editing their own grade.
 *
 * @param req - The request object with `id` param and {@link UpdateGradeInput} body.
 * @param res - The response object.
 */
export async function update(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('resource.error.unauthorized', undefined, { defaultValue: 'Unauthorized.' }),
      errorKey: 'resource.error.unauthorized',
    })
    return
  }
  if (!(await isGradeAdmin(res))) {
    res.status(403).json({
      error: t('grade.error.forbidden', undefined, {
        defaultValue: 'Access denied',
      }),
      errorKey: 'grade.error.forbidden',
    })
    return
  }

  const id = req.params.id as string
  const input = (req.body ?? {}) as UpdateGradeInput

  try {
    const result = await withGradeWrite({ gradeId: id }, async () => {
      const grade = await findById<Grade>('grades', id)
      if (!grade) {
        return {
          status: 404,
          key: 'grade.error.notFound',
          message: 'Grade not found',
        } as const
      }

      const nextScorePoints = input.scorePoints ?? grade.scorePoints
      const nextMaxPoints = input.maxPoints ?? grade.maxPoints
      if (!Number.isFinite(nextScorePoints) || !Number.isFinite(nextMaxPoints)) {
        return {
          status: 400,
          key: 'grade.error.scoreNumeric',
          message: 'scorePoints and maxPoints must be numbers',
        } as const
      }
      if (nextMaxPoints <= 0) {
        return {
          status: 400,
          key: 'grade.error.maxPointsPositive',
          message: 'maxPoints must be greater than zero',
        } as const
      }
      if (nextScorePoints < 0 || nextScorePoints > nextMaxPoints) {
        return {
          status: 400,
          key: 'grade.error.scoreOutOfRange',
          message: 'scorePoints must be between 0 and maxPoints',
        } as const
      }

      const data: Record<string, unknown> = { updatedAt: new Date().toISOString() }
      if (input.scorePoints != null) data.scorePoints = input.scorePoints
      if (input.maxPoints != null) data.maxPoints = input.maxPoints
      if (input.comment !== undefined) data.comment = input.comment
      if (input.scale) {
        const percent = toPercent(nextScorePoints, nextMaxPoints)
        data.letter = percent !== null ? resolveLetter(percent, input.scale) : null
      }
      const mutation = await updateById<Grade>('grades', id, data)
      return { status: 200, data: mutation.data } as const
    })
    if (result.status !== 200) {
      res.status(result.status).json({
        error: t(result.key, undefined, { defaultValue: result.message }),
        errorKey: result.key,
      })
      return
    }
    logger.debug('Grade updated', { id })
    res.json(result.data)
  } catch (error) {
    logger.error('Failed to update grade', { id, error })
    res.status(500).json({
      error: t('grade.error.updateFailed', undefined, {
        defaultValue: 'Failed to update grade',
      }),
      errorKey: 'grade.error.updateFailed',
    })
  }
}
