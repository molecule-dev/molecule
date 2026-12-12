# frozen_string_literal: true

require_relative '../support'
require_relative '../../../utilities/slug'
require_relative 'schema'
require_relative 'validation'

module Molecule
  module Resources
    module MessagingBooking
      module Property
        TABLE = 'properties'

        # Visibility and modification guards shared with related resources.
        module Access
          module_function

          def failure(res, status, code, message) = Support.send_error(res, status, "property.error.#{code}", message)
          def unauth(res) = failure(res, 401, 'unauthorized', 'Unauthorized')
          def missing(res) = failure(res, 404, 'notFound', 'Property not found')
          def forbidden(res) = failure(res, 403, 'forbidden', 'You do not have access to this property')

          def load(id)
            row = Database.find_by_id(TABLE, id)
            row if row && !row['deletedAt']
          end

          def visible?(row, user) = row && (row['status'] == 'active' || (row['ownerId'] == user && !user.nil?))

          def with_owned(id, user, res)
            return unauth(res) unless user

            row = load(id)
            return missing(res) unless row
            return forbidden(res) unless row['ownerId'] == user

            yield
          end

          def failed(res, key, message, error) = Support.operation_failed(res, "property.error.#{key}", message, error)
        end

        # Property catalog CRUD handlers.
        module Handlers
          DEFAULTS = %w[description addressLine2 region postalCode latitude longitude coverImageUrl].to_h do |field|
            [field, nil]
          end.merge('type' => 'apartment', 'status' => 'draft').freeze
          MUTABLE = (DEFAULTS.keys + %w[name addressLine1 city countryCode]).freeze

          module_function

          def create(req, res)
            user = Support.session_user_id(res)
            return Access.unauth(res) unless user

            input = Support.normalize_hash(req.body)
            return unless Validation.valid_property?(input, res, create: true)

            name = input.fetch('name')
            return Access.failure(res, 400, 'invalidName', 'Property name is invalid') if invalid_slug?(name)

            res.status(201).json(create_property(user, input))
          rescue StandardError => e
            Access.failed(res, 'createFailed', 'Failed to create property', e)
          end

          def invalid_slug?(name) = Slug.slugify(name, max_length: 255).empty?

          def create_property(user, input)
            attrs = DEFAULTS.merge(normalized_fields(input))
            attrs.merge!('slug' => unique_slug(input['name']), 'ownerId' => user, 'unitCount' => 0)
            Database.create(TABLE, attrs)[:data]
          end

          def unique_slug(name)
            Slug.unique_slug(name, max_length: 255) do |candidate|
              Database.find_one(TABLE, Support.where(slug: candidate))
            end
          end

          def normalized_fields(input)
            attrs = input.slice(*MUTABLE).compact
            %w[name addressLine1 city countryCode].each { |field| attrs[field] = attrs[field].strip }
            attrs['countryCode'] = attrs['countryCode'].upcase
            attrs
          end

          def read(req, res)
            property = Access.load(req.param)
            Access.visible?(property, Support.session_user_id(res)) ? res.json(property) : Access.missing(res)
          rescue StandardError => e
            Access.failed(res, 'readFailed', 'Failed to read property', e)
          end

          def list(req, res)
            page = [Support.js_parse_int(req.query['page'], 1), 1].max
            limit = Support.clamp_limit(req.query['perPage'], max: 100)
            where = list_conditions(req.query, Support.session_user_id(res))
            data = Database.find_many(TABLE, where:, limit:, offset: (page - 1) * limit,
                                             orderBy: Support.order(createdAt: :desc))
            res.json({ 'data' => data, 'page' => page, 'perPage' => limit })
          rescue StandardError => e
            Access.failed(res, 'listFailed', 'Failed to list properties', e)
          end

          def list_conditions(query, user)
            fields = query.slice('type', 'city').reject { |_key, value| value.to_s.empty? }
            status = query['status']
            if user && !status.to_s.empty? && status != 'active'
              fields.merge!('status' => status, 'ownerId' => user)
            else
              fields['status'] = 'active'
            end
            [{ field: 'deletedAt', operator: 'is_null' }] + Support.where(fields)
          end

          def update(req, res)
            user = Support.session_user_id(res)
            return Access.unauth(res) unless user

            input = Support.normalize_hash(req.body)
            return unless Validation.valid_property?(input, res)

            Access.with_owned(req.param, user, res) { res.json(update_property(req.param, input)) }
          rescue StandardError => e
            Access.failed(res, 'updateFailed', 'Failed to update property', e)
          end

          def update_property(id, input)
            attrs = input.slice(*MUTABLE).merge('updatedAt' => DateSupport.iso_now)
            attrs['countryCode'] = attrs['countryCode'].upcase if attrs.key?('countryCode')
            Database.update_by_id(TABLE, id, attrs)[:data]
          end

          def del(req, res)
            id = req.param
            Access.with_owned(id, Support.session_user_id(res), res) do
              now = DateSupport.iso_now
              Database.update_by_id(TABLE, id, { 'deletedAt' => now, 'updatedAt' => now })
              res.status(204).finish
            end
          rescue StandardError => e
            Access.failed(res, 'deleteFailed', 'Failed to delete property', e)
          end
        end
      end
    end
  end
end
