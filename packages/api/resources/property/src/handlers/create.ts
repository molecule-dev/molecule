import { create as dbCreate } from '@molecule/api-database'
import { t } from '@molecule/api-i18n'
import { logger } from '@molecule/api-logger'
import type { MoleculeRequest, MoleculeResponse } from '@molecule/api-resource'
import { slugify, uniqueSlugInTable } from '@molecule/api-slug'

import type { CreatePropertyInput, Property } from '../types.js'

/**
 * Creates a new property with a unique slug derived from the name.
 * @param req - The incoming request with {@link CreatePropertyInput} body.
 * @param res - The response object.
 */
export async function create(req: MoleculeRequest, res: MoleculeResponse): Promise<void> {
  const userId = (res.locals.session as { userId?: string } | undefined)?.userId
  if (!userId) {
    res.status(401).json({
      error: t('property.error.unauthorized', undefined, { defaultValue: 'Unauthorized' }),
      errorKey: 'property.error.unauthorized',
    })
    return
  }

  const input = (req.body ?? {}) as CreatePropertyInput

  if (typeof input.name !== 'string' || !input.name.trim()) {
    res.status(400).json({
      error: t('property.error.nameRequired', undefined, {
        defaultValue: 'Property name is required',
      }),
      errorKey: 'property.error.nameRequired',
    })
    return
  }

  if (
    typeof input.addressLine1 !== 'string' ||
    !input.addressLine1.trim() ||
    typeof input.city !== 'string' ||
    !input.city.trim() ||
    typeof input.countryCode !== 'string' ||
    !/^[A-Za-z]{2}$/.test(input.countryCode.trim())
  ) {
    res.status(400).json({
      error: t('property.error.addressRequired', undefined, {
        defaultValue: 'Address line 1, city, and country code are required',
      }),
      errorKey: 'property.error.addressRequired',
    })
    return
  }

  if (
    (input.latitude !== undefined &&
      input.latitude !== null &&
      (typeof input.latitude !== 'number' ||
        !Number.isFinite(input.latitude) ||
        input.latitude < -90 ||
        input.latitude > 90)) ||
    (input.longitude !== undefined &&
      input.longitude !== null &&
      (typeof input.longitude !== 'number' ||
        !Number.isFinite(input.longitude) ||
        input.longitude < -180 ||
        input.longitude > 180))
  ) {
    res.status(400).json({
      error: t('resource.error.badRequest', undefined, {
        defaultValue: 'Bad request.',
      }),
      errorKey: 'resource.error.badRequest',
    })
    return
  }

  let slug = slugify(input.name, { maxLength: 255 })
  if (!slug) {
    res.status(400).json({
      error: t('property.error.invalidName', undefined, {
        defaultValue: 'Property name is invalid',
      }),
      errorKey: 'property.error.invalidName',
    })
    return
  }

  // The plain slug, or the next free one (name-2, name-3 …): `@molecule/api-slug`.
  slug = await uniqueSlugInTable('properties', 'slug', input.name, { maxLength: 255 })

  try {
    const result = await dbCreate<Property>('properties', {
      ownerId: userId,
      name: input.name.trim(),
      slug,
      description: input.description ?? null,
      type: input.type ?? 'apartment',
      status: input.status ?? 'draft',
      addressLine1: input.addressLine1.trim(),
      addressLine2: input.addressLine2 ?? null,
      city: input.city.trim(),
      region: input.region ?? null,
      postalCode: input.postalCode ?? null,
      countryCode: input.countryCode.trim().toUpperCase(),
      latitude: input.latitude ?? null,
      longitude: input.longitude ?? null,
      unitCount: 0,
      coverImageUrl: input.coverImageUrl ?? null,
    })

    logger.debug('Property created', { propertyId: result.data?.id, slug })
    res.status(201).json(result.data)
  } catch (error) {
    logger.error('Failed to create property', { slug, error })
    res.status(500).json({
      error: t('property.error.createFailed', undefined, {
        defaultValue: 'Failed to create property',
      }),
      errorKey: 'property.error.createFailed',
    })
  }
}
