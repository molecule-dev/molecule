# frozen_string_literal: true

require_relative 'authorizers'
require_relative 'schema'
require_relative 'utilities'

module Molecule
  module Resources
    module Commerce
      module RoomType
        TABLE = 'room_types'

        # HTTP handlers for room-type CRUD endpoints.
        module Handlers
          module_function

          def create(req, res)
            return unless Authorizers.assert_admin?(res)

            input = Support.normalize_hash(req.body)
            err = Utilities.validate_create_input(input)
            return Support.send_error(res, 400, err, 'Invalid room-type payload') if err

            row = Database.create(TABLE, Attributes.build_create_attrs(input))[:data]
            res.status(201).json(Utilities.to_room_type(row))
          rescue StandardError
            Support.send_error(res, 500, 'roomType.error.createFailed', 'Failed to create room type')
          end

          def list(req, res)
            res.json(room_type_page(req.query))
          rescue StandardError
            Support.send_error(res, 500, 'roomType.error.listFailed', 'Failed to list room types')
          end

          def room_type_page(query)
            page = [1, Support.js_parse_int(query.fetch('page', '1'), 1)].max
            limit = Support.js_parse_int(query.fetch('limit', '20'), 20).clamp(1, 100)
            where = build_list_where(query)
            total = Database.count(TABLE, where)
            rows = Database.find_many(TABLE, where:, orderBy: [{ field: 'capacity', direction: 'desc' }],
                                             limit:, offset: (page - 1) * limit)
            { 'data' => rows.map { |r| Utilities.to_room_type(r) }, 'total' => total, 'page' => page, 'limit' => limit }
          end

          def read(req, res)
            row = Database.find_by_id(TABLE, req.param('id'))
            return Support.send_error(res, 404, 'roomType.error.notFound', 'Room type not found') unless row

            res.json(Utilities.to_room_type(row))
          rescue StandardError
            Support.send_error(res, 500, 'roomType.error.readFailed', 'Failed to read room type')
          end

          def update(req, res)
            return unless Authorizers.assert_admin?(res)

            input = Support.normalize_hash(req.body)
            return unless Attributes.validate_update_bounds?(input, res)

            apply_update(req.param('id'), input, res)
          rescue StandardError
            Support.send_error(res, 500, 'roomType.error.updateFailed', 'Failed to update room type')
          end

          def del(req, res)
            return unless Authorizers.assert_admin?(res)

            result = Database.delete_by_id(TABLE, req.param('id'))
            if result[:affected].zero?
              return Support.send_error(res, 404, 'roomType.error.notFound',
                                        'Room type not found')
            end

            res.status(204).finish
          rescue StandardError
            Support.send_error(res, 500, 'roomType.error.deleteFailed', 'Failed to delete room type')
          end

          def build_list_where(query)
            where = []
            if query['propertyId'].is_a?(String) && !query['propertyId'].empty?
              where << { field: 'propertyId', operator: '=',
                         value: query['propertyId'] }
            end
            where << { field: 'active', operator: '=', value: true } if active_only?(query['activeOnly'])
            append_min_capacity(where, query['minCapacity'])
            where
          end

          def active_only?(val)
            val.is_a?(String) ? val != 'false' : val == true
          end

          def append_min_capacity(where, raw)
            return if raw.nil?

            match = raw.to_s.strip.match(/\A[+-]?\d+/)
            where << { field: 'capacity', operator: '>=', value: match[0].to_i } if match
          end

          def apply_update(id, input, res)
            existing = Database.find_by_id(TABLE, id)
            return Support.send_error(res, 404, 'roomType.error.notFound', 'Room type not found') unless existing

            patch = Attributes.build_update_patch(input)
            result = Database.update_by_id(TABLE, id, patch)
            merged = result[:data] || existing.merge(patch.transform_keys(&:to_s))
            res.json(Utilities.to_room_type(merged))
          end
        end

        # Room-type attribute normalization and numeric bounds checks.
        module Attributes
          BOUNDS = { 'capacity' => [1, 'invalidCapacity', 'capacity must be a positive number'],
                     'baseRateCents' => [0, 'invalidRate', 'baseRateCents must be a non-negative number'],
                     'totalUnits' => [0, 'invalidTotalUnits', 'totalUnits must be a non-negative number'] }.freeze

          module_function

          def build_create_attrs(input)
            fields = %w[propertyId name description capacity baseRateCents currency totalUnits]
            attrs = fields.to_h { |key| [key, input[key]] }
            structured = %w[amenities photos].to_h { |key| [key, JSON.generate(input[key] || [])] }
            attrs.merge(structured, 'active' => input['active'].nil? || input['active'],
                                    'metadata' => serialize_metadata(input['metadata']))
          end

          def validate_update_bounds?(input, res)
            invalid = BOUNDS.find { |field, rule| bad_num?(input[field], rule.first) }
            return true unless invalid

            _field, (_minimum, code, message) = invalid
            Support.send_error(res, 400, "roomType.error.#{code}", message)
            false
          end

          def bad_num?(val, min)
            !val.nil? && (!val.is_a?(Numeric) || !val.finite? || val < min)
          end

          def build_update_patch(input)
            patch = input.slice('name', 'description', 'capacity', 'baseRateCents', 'currency', 'totalUnits', 'active')
            patch.merge!(input.slice('amenities', 'photos').transform_values { |value| JSON.generate(value) })
            patch['metadata'] = serialize_metadata(input['metadata']) if input.key?('metadata')
            patch
          end

          def serialize_metadata(value)
            JSON.generate(value) if value
          end
        end
      end
    end
  end
end
