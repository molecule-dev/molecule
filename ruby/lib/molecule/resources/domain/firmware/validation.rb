# frozen_string_literal: true

require_relative '../validator'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module Firmware
        # Zod-compatible request validators for firmware versions and rollouts.
        module Validation
          module_function

          def parse_create_firmware(raw)
            validate_object(raw) do |issues, input|
              required = %w[version device_type].to_h do |field|
                [field, Validator.check_string(issues, field, input, field, min: 1)]
              end
              required.merge(common_firmware_fields(issues, input))
            end
          end

          def parse_update_firmware(raw)
            validate_object(raw) do |issues, input|
              common_firmware_fields(issues, input).merge(enum_field(issues, input, 'status', FIRMWARE_STATUSES))
            end
          end

          def parse_list_firmware_query(raw)
            validate_object(raw) do |issues, input|
              parse_paging(issues, input).merge(string_field(issues, input, 'device_type'),
                                                enum_field(issues, input, 'status', FIRMWARE_STATUSES))
            end
          end

          def parse_create_rollout(raw)
            validate_object(raw) do |issues, input|
              data = { 'firmware_id' => Validator.check_string(issues, 'firmware_id', input, 'firmware_id', min: 1) }
              data['device_ids'] = parse_string_array(issues, input, 'device_ids') if input.key?('device_ids')
              data.merge(string_field(issues, input, 'fleet_id', nullable: true),
                         enum_field(issues, input, 'strategy', ROLLOUT_STRATEGIES))
            end
          end

          def parse_list_rollouts_query(raw)
            validate_object(raw) do |issues, input|
              parse_paging(issues, input).merge(string_field(issues, input, 'firmware_id'),
                                                enum_field(issues, input, 'status', ROLLOUT_STATUSES))
            end
          end

          def parse_device_status(raw)
            validate_object(raw) do |issues, input|
              data = { 'status' => Validator.check_enum(issues, 'status', input, 'status', TASK_STATUSES) }
              data.merge(string_field(issues, input, 'error_message', nullable: true))
            end
          end

          def validate_object(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = yield issues, input
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def common_firmware_fields(issues, input)
            data = string_field(issues, input, 'release_notes')
            data.merge!(string_field(issues, input, 'download_url', url: true, nullable: true),
                        string_field(issues, input, 'checksum', nullable: true))
            if input.key?('file_size')
              data['file_size'] = Validator.check_number(issues, 'file_size', input, 'file_size',
                                                         coerce: true, int: true, min: 0)
            end
            data
          end

          def string_field(issues, input, key, **options)
            input.key?(key) ? { key => Validator.check_string(issues, key, input, key, options) } : {}
          end

          def enum_field(issues, input, key, allowed)
            input.key?(key) ? { key => Validator.check_enum(issues, key, input, key, allowed) } : {}
          end

          def parse_paging(issues, input)
            {
              'page' => Validator.check_number(issues, 'page', input, 'page', coerce: true, int: true, positive: true,
                                                                              default: 1),
              'limit' => Validator.check_number(issues, 'limit', input, 'limit', coerce: true, int: true,
                                                                                 positive: true, max: 500, default: 50)
            }
          end

          def parse_string_array(issues, input, key)
            val = input[key]
            return Validator.invalid_type(issues, key, 'array', input, key) unless val.is_a?(Array)

            val.each_with_index.map do |item, idx|
              Validator.check_string(issues, "#{key}.#{idx}", { idx.to_s => item }, idx.to_s)
            end
          end
        end
      end
    end
  end
end
