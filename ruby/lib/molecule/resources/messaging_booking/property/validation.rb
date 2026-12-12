# frozen_string_literal: true

module Molecule
  module Resources
    module MessagingBooking
      module Property
        # Catalog and related input validation.
        module Validation
          module_function

          def valid_property?(input, res, create: false)
            if (create || input.key?('name')) && !text?(input['name'])
              Access.failure(res, 400, 'nameRequired', 'Property name is required')
            elsif !valid_address?(input, create:)
              Access.failure(res, 400, 'addressRequired', 'Address line 1, city, and country code are required')
            elsif valid_number?(input['latitude'], -90, 90) && valid_number?(input['longitude'], -180, 180)
              return true
            else
              bad_request(res)
            end
            false
          end

          def valid_address?(input, create:)
            country = input['countryCode']
            return false if (create || input.key?('countryCode')) && !country_code?(country)

            !create || %w[addressLine1 city].all? { |field| text?(input[field]) }
          end

          def country_code?(value) = value.is_a?(String) && value.strip.match?(/\A[A-Za-z]{2}\z/)
          def text?(value) = value.is_a?(String) && !value.strip.empty?

          def valid_number?(value, min, max)
            value.nil? || (value.is_a?(Numeric) && value.finite? && value.between?(min, max))
          end

          def valid_unit?(data)
            return false unless valid_integer?(data['floor'], -2_147_483_648)
            return false unless valid_number?(data['areaSquareMetres'], 0, Float::INFINITY)

            %w[bedrooms bathrooms maxOccupancy].all? { |field| valid_integer?(data[field], 0) }
          end

          def valid_integer?(value, lower)
            valid_number?(value, lower, 2_147_483_647) && (value.nil? || value == value.to_i)
          end

          def bad_request(res) = Support.send_error(res, 400, 'resource.error.badRequest', 'Bad request.')
        end
      end
    end
  end
end
