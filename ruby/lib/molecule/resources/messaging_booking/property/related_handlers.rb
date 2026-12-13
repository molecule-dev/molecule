# frozen_string_literal: true

require_relative 'handlers'

module Molecule
  module Resources
    module MessagingBooking
      module Property
        # Property units, photos and amenities.
        module RelatedHandlers
          UNIT_DEFAULTS = %w[description floor bedrooms bathrooms maxOccupancy areaSquareMetres].to_h do |field|
            [field, nil]
          end.merge('isAvailable' => true).freeze

          module_function

          def list_units(req, res) = list_related(req, res, 'units', Support.order(createdAt: :asc))

          def list_photos(req, res) = list_related(req, res, 'photos', Support.order(position: :asc, createdAt: :asc))

          def list_amenities(req, res) = list_related(req, res, 'amenities', Support.order(code: :asc))

          def list_related(req, res, category, order)
            id = req.param
            return Access.missing(res) unless Access.visible?(Access.load(id), Support.session_user_id(res))

            res.json(Database.find_many("property_#{category}", where: Support.where(propertyId: id), orderBy: order))
          rescue StandardError => e
            Access.failed(res, "list#{category.capitalize}Failed", "Failed to list property #{category}", e)
          end

          def create_unit(req, res)
            with_input(req, res) do |id, data|
              unless Validation.text?(data['name'])
                return Access.failure(res, 400, 'unitNameRequired',
                                      'Unit name is required')
              end
              return Validation.bad_request(res) unless Validation.valid_unit?(data)

              res.status(201).json(insert_unit(id, data))
            end
          rescue StandardError => e
            Access.failed(res, 'createUnitFailed', 'Failed to create property unit', e)
          end

          def insert_unit(id, data)
            fields = UNIT_DEFAULTS.merge(data.slice(*UNIT_DEFAULTS.keys).compact)
            fields.merge!('propertyId' => id, 'name' => data['name'].strip)
            Support.with_row_write(TABLE, id) do
              unit = Database.create('property_units', fields)[:data]
              count = Database.count('property_units', Support.where(propertyId: id))
              Database.update_by_id(TABLE, id, { 'unitCount' => count, 'updatedAt' => DateSupport.iso_now })
              unit
            end
          end

          def create_photo(req, res)
            with_input(req, res) do |id, data|
              url = data['url']
              return Access.failure(res, 400, 'photoUrlRequired', 'Photo URL is required') unless Validation.text?(url)

              attrs = { 'propertyId' => id, 'url' => url.strip, 'caption' => data['caption'],
                        'position' => data['position'] || 0 }
              res.status(201).json(Database.create('property_photos', attrs)[:data])
            end
          rescue StandardError => e
            Access.failed(res, 'createPhotoFailed', 'Failed to create property photo', e)
          end

          def create_amenity(req, res)
            with_input(req, res) do |id, data|
              code, label = data.values_at('code', 'label')
              return missing_amenity_fields(res) unless Validation.text?(code) && Validation.text?(label)

              insert_amenity(res, id, code.strip.downcase, label.strip)
            end
          rescue StandardError => e
            Access.failed(res, 'createAmenityFailed', 'Failed to create property amenity', e)
          end

          def insert_amenity(res, id, code, label)
            return amenity_exists(res) if Database.find_one('property_amenities', Support.where(propertyId: id, code:))

            res.status(201).json(Database.create('property_amenities', { 'propertyId' => id, 'code' => code,
                                                                         'label' => label })[:data])
          rescue StandardError => e
            raise unless Support.unique_violation?(e)

            amenity_exists(res)
          end

          def missing_amenity_fields(res)
            Access.failure(res, 400, 'amenityFieldsRequired', 'Amenity code and label are required')
          end

          def amenity_exists(res)
            Access.failure(res, 409, 'amenityExists', 'Amenity with this code already exists for this property')
          end

          def with_input(req, res)
            id = req.param
            Access.with_owned(id, Support.session_user_id(res), res) { yield id, Support.normalize_hash(req.body) }
          end
        end
      end
    end
  end
end
