# frozen_string_literal: true

require_relative '../validator'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module Readings
        # Zod-compatible request validators for readings ingestion and queries.
        module Validation
          module_function

          def parse_create(raw, prefix: '')
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = parse_reading_fields(issues, input, prefix)
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_bulk(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            readings = parse_readings_array(issues, input)
            issues.empty? ? { success: true, data: { 'readings' => readings } } : { success: false, issues: }
          end

          def parse_query(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = parse_query_fields(issues, input)
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_reading_fields(issues, input, prefix)
            data = {
              'sensor_id' => Validator.check_string(issues, "#{prefix}sensor_id", input, 'sensor_id', min: 1, max: 120),
              'metric' => Validator.check_string(issues, "#{prefix}metric", input, 'metric', min: 1, max: 80),
              'value' => Validator.check_number(issues, "#{prefix}value", input, 'value')
            }
            parse_optional_reading_fields(issues, input, prefix, data)
            data
          end

          def parse_optional_reading_fields(issues, input, prefix, data)
            if input.key?('unit')
              data['unit'] =
                Validator.check_string(issues, "#{prefix}unit", input, 'unit', max: 40,
                                                                               nullable: true)
            end
            if input.key?('recorded_at')
              data['recorded_at'] =
                parse_timestamp(issues, "#{prefix}recorded_at", input, 'recorded_at')
            end
            data['metadata'] = parse_metadata(issues, "#{prefix}metadata", input) if input.key?('metadata')
          end

          def parse_readings_array(issues, input)
            val = input['readings']
            return Validator.invalid_type(issues, 'readings', 'array', input, 'readings') unless val.is_a?(Array)

            check_batch_size(issues, val.size)
            val.each_with_index.map { |entry, idx| parse_bulk_item(issues, entry, idx) }
          end

          def check_batch_size(issues, size)
            if size.zero?
              Validator.add_issue(issues, 'readings', 'too_small', 'Too small: expected array to have >=1 items')
            elsif size > 10_000
              Validator.add_issue(issues, 'readings', 'too_big', 'Too big: expected array to have <=10000 items')
            end
          end

          def parse_bulk_item(issues, entry, idx)
            res = parse_create(entry, prefix: "readings.#{idx}.")
            unless res[:success]
              issues.concat(res[:issues].map { |i| i['field'].empty? ? i.merge('field' => "readings.#{idx}") : i })
              return nil
            end
            res[:data]
          end

          def parse_query_fields(issues, input)
            data = {}
            %w[sensor_id metric].each do |field|
              data[field] = Validator.check_string(issues, field, input, field) if input.key?(field)
            end
            data['from'] = parse_timestamp(issues, 'from', input, 'from') if input.key?('from')
            data['to'] = parse_timestamp(issues, 'to', input, 'to') if input.key?('to')
            data.merge!(parse_aggregation_options(issues, input))
          end

          def parse_aggregation_options(issues, input)
            data = {}
            if input.key?('granularity')
              data['granularity'] = Validator.check_enum(issues, 'granularity', input, 'granularity', GRANULARITIES)
            end
            if input.key?('limit')
              data['limit'] = Validator.check_number(issues, 'limit', input, 'limit', coerce: true, int: true, min: 1,
                                                                                      max: 10_000)
            end
            data
          end

          def parse_timestamp(issues, field, input, key)
            val = Validator.check_string(issues, field, input, key)
            return nil unless val
            return val if Validator.valid_date_input?(val)

            Validator.add_issue(issues, field, 'custom', 'Invalid timestamp')
          end

          def parse_metadata(issues, field, input)
            val = input['metadata']
            return val if val.is_a?(Hash)

            Validator.invalid_type(issues, field, 'record', input, 'metadata')
          end
        end
      end
    end
  end
end
