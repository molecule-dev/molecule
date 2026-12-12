# frozen_string_literal: true

require 'json'

module Molecule
  module Resources
    module Commerce
      module RoomType
        MAX_SAFE_INT = 9_007_199_254_740_991

        # Serialization and payload validation helpers for room types.
        module Utilities
          module_function

          def parse_string_array(raw)
            return [] unless raw.is_a?(String) && !raw.empty?

            parsed = JSON.parse(raw)
            parsed.is_a?(Array) ? parsed.grep(String) : []
          rescue JSON::ParserError
            []
          end

          def parse_metadata(raw)
            return nil unless raw.is_a?(String) && !raw.empty?

            parsed = JSON.parse(raw)
            parsed.is_a?(Hash) ? parsed : nil
          rescue JSON::ParserError
            nil
          end

          def to_room_type(row)
            result = base_room_type(row)
            result['description'] = row['description'] if row['description'] && !row['description'].empty?
            meta = parse_metadata(row['metadata'])
            result['metadata'] = meta if meta
            result
          end

          def base_room_type(row)
            {
              'id' => row['id'], 'propertyId' => row['propertyId'], 'name' => row['name'],
              'capacity' => row['capacity'], 'baseRateCents' => row['baseRateCents'],
              'currency' => row['currency'], 'amenities' => parse_string_array(row['amenities']),
              'photos' => parse_string_array(row['photos']), 'totalUnits' => row['totalUnits'],
              'active' => row['active'], 'createdAt' => row['createdAt'], 'updatedAt' => row['updatedAt']
            }
          end

          def validate_create_input(input)
            return 'roomType.error.fieldsRequired' unless required_strings?(input)
            return 'roomType.error.invalidCapacity' unless int_at_least?(input['capacity'], 1)
            return 'roomType.error.invalidRate' unless safe_non_negative_int?(input['baseRateCents'])
            return 'roomType.error.invalidTotalUnits' unless int_at_least?(input['totalUnits'], 0)

            nil
          end

          def required_strings?(input)
            %w[propertyId name currency].all? { |k| input[k].is_a?(String) && !input[k].empty? }
          end

          def int_at_least?(val, min)
            val.is_a?(Numeric) && val.finite? && val == val.to_i && val >= min
          end

          def safe_non_negative_int?(val)
            int_at_least?(val, 0) && val <= MAX_SAFE_INT
          end
        end
      end
    end
  end
end
