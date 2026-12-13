import { getAnalytics, getLogger } from '@molecule/api-bond'
import { updateById } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import type { MoleculeRequest } from '@molecule/api-resource'

import { updatePropsSchema } from '../schema.js'

const analytics = getAnalytics()
const logger = getLogger()

type ValidationIssue = { field: string; message: string }

type Refusal = {
  statusCode: 400
  body: {
    error: string
    errorKey: string
    field?: string
    issues?: ValidationIssue[]
  }
}

const badRequest = (issues?: ValidationIssue[]): Refusal => {
  const firstField = issues?.find((issue) => issue.field.length > 0)?.field
  return {
    statusCode: 400,
    body: {
      error: t('device.error.badRequest'),
      errorKey: 'device.error.badRequest',
      ...(firstField ? { field: firstField } : {}),
      ...(issues && issues.length > 0 ? { issues } : {}),
    },
  }
}

/**
 * Updates a device's allowed fields: `name`, `pushPlatform`, `pushSubscription`, and
 * `hasPushSubscription`, each read as {@link updatePropsSchema} defines it. A value that
 * is not what its field holds is refused with field-level `field` and `issues` details
 * and nothing is stored. Automatically sets `updatedAt` to the current timestamp.
 * @param resource - The device resource configuration (name, tableName).
 * @param resource.name - The resource name.
 * @param resource.tableName - The database table name for devices.
 * @returns A request handler that responds with the updated props on success.
 */
export const update = ({ name: _name, tableName }: { name: string; tableName: string }) => {
  return async (req: MoleculeRequest) => {
    try {
      const id = String(req.params.id)
      const parsed = updatePropsSchema.safeParse(req.body)
      if (!parsed.success) {
        const issues: ValidationIssue[] = parsed.error.issues.map((issue) => ({
          field: issue.path.map(String).join('.'),
          message: issue.message,
        }))
        return badRequest(issues)
      }
      const props: Record<string, unknown> = {
        updatedAt: new Date().toISOString(),
        ...parsed.data,
      }

      const result = await updateById(tableName, id, props)

      if (!result?.affected) {
        return {
          statusCode: 404,
          body: { error: t('device.error.notFound'), errorKey: 'device.error.notFound' },
        }
      }

      if ('pushSubscription' in parsed.data || 'hasPushSubscription' in parsed.data) {
        analytics
          .track({
            name: 'device.push_subscribed',
            properties: { deviceId: id, hasPushSubscription: props.hasPushSubscription },
          })
          .catch((error) => {
            logger.debug('device.push_subscribed analytics track failed', { error, deviceId: id })
          })
      }

      return { statusCode: 200, body: { props } }
    } catch (error) {
      logger.error(error)
      return badRequest()
    }
  }
}
