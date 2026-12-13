# frozen_string_literal: true

require_relative '../validator'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module Medication
        TIME_OF_DAY_RE = /\A\d{2}:\d{2}\z/

        # Zod-compatible request validators for medication schedules and dose logs.
        module Validation
          module_function

          def valid_date_input?(value) = Validator.valid_date_input?(value)
          alias is_valid_date_input valid_date_input?

          def parse_create(raw) = parse_medication(raw, create: true)
          def parse_update(raw) = parse_medication(raw, create: false)

          def parse_medication(raw, create:)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = parse_identity_fields(issues, input, create:)
            data.merge!(parse_schedule_fields(issues, input))
            data['notes'] = parse_notes(issues, input) if input.key?('notes')
            if !create && input.key?('is_active')
              data['is_active'] =
                Validator.check_boolean(issues, 'is_active', input, 'is_active')
            end
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_identity_fields(issues, input, create:)
            fields = {
              'name' => { min: 1, max: 255, optional: !create }, 'generic_name' => { max: 255, nullable: true },
              'dosage' => { min: 1, max: 80, optional: !create }, 'unit' => { max: 40, nullable: true }
            }
            fields.each_with_object({}) do |(key, options), data|
              next unless input.key?(key) || options[:optional] == false

              data[key] = Validator.check_string(issues, key, input, key, options)
            end
          end

          def parse_log_create(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = {}
            data['taken_at'] = parse_date_field(issues, input, 'taken_at', nullable: false) if input.key?('taken_at')
            data.merge!(optional_enum(issues, input, 'status', LOG_STATUSES))
            data['notes'] = parse_notes(issues, input) if input.key?('notes')
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_schedule_fields(issues, input)
            data = optional_enum(issues, input, 'frequency', MEDICATION_FREQUENCIES)
            data['times_of_day'] = parse_times_of_day(issues, input) if input.key?('times_of_day')
            %w[start_date end_date].each do |key|
              data[key] = parse_date_field(issues, input, key, nullable: true) if input.key?(key)
            end
            data
          end

          def optional_enum(issues, input, key, values)
            input.key?(key) ? { key => Validator.check_enum(issues, key, input, key, values) } : {}
          end

          def parse_notes(issues, input)
            Validator.check_string(issues, 'notes', input, 'notes', max: 2000, nullable: true)
          end

          def parse_times_of_day(issues, input)
            val = input['times_of_day']
            unless val.is_a?(Array)
              return Validator.invalid_type(issues, 'times_of_day', 'array', input,
                                            'times_of_day')
            end

            val.each_with_index.map do |entry, idx|
              Validator.check_string(issues, "times_of_day.#{idx}", { idx.to_s => entry }, idx.to_s,
                                     regex: TIME_OF_DAY_RE)
            end
          end

          def parse_date_field(issues, input, key, nullable:)
            return nil if nullable && input[key].nil?

            val = Validator.check_string(issues, key, input, key)
            return nil unless val
            return val if valid_date_input?(val)

            Validator.add_issue(issues, key, 'custom', 'Invalid date')
          end
        end
      end
    end
  end
end
