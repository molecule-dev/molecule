# frozen_string_literal: true

require_relative '../validator'
require_relative 'schema'

module Molecule
  module Resources
    module Domain
      module JournalEntry
        # Zod-compatible request validators for journal-entry endpoints.
        module Validation
          module_function

          def parse_create(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = parse_entry_fields(issues, input, required: true)
            parse_optional_fields(issues, input, data)
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_update(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            data = parse_entry_fields(issues, input, required: false)
            parse_optional_fields(issues, input, data)
            issues.empty? ? { success: true, data: } : { success: false, issues: }
          end

          def parse_id_param(raw)
            input, issues = Validator.ensure_object(raw)
            return { success: false, issues: } unless input

            id = Validator.check_string(issues, 'id', input, 'id', min: 1)
            issues.empty? ? { success: true, data: { 'id' => id } } : { success: false, issues: }
          end

          def parse_entry_fields(issues, input, required:)
            data = {}
            data['mood'] = Validator.check_enum(issues, 'mood', input, 'mood', MOOD_VALUES) if input.key?('mood')
            data['title'] = Validator.check_string(issues, 'title', input, 'title', max: 240) if input.key?('title')
            if required || input.key?('body')
              data['body'] = Validator.check_string(issues, 'body', input, 'body', min: 1, max: 50_000)
            end
            data
          end

          def parse_optional_fields(issues, input, data)
            data['tags'] = parse_tags(issues, input) if input.key?('tags')
            if input.key?('prompt_id')
              data['prompt_id'] =
                Validator.check_string(issues, 'prompt_id', input, 'prompt_id', uuid: true)
            end
            data['written_at'] = parse_written_at(issues, input) if input.key?('written_at')
          end

          def parse_tags(issues, input)
            val = input['tags']
            return Validator.invalid_type(issues, 'tags', 'array', input, 'tags') unless val.is_a?(Array)

            if val.length > 50
              Validator.add_issue(issues, 'tags', 'too_big',
                                  'Too big: expected array to have <=50 items')
            end
            val.each_with_index.map do |tag, idx|
              Validator.check_string(issues, "tags.#{idx}", { idx.to_s => tag }, idx.to_s, min: 1, max: 64)
            end
          end

          def parse_written_at(issues, input)
            val = Validator.check_string(issues, 'written_at', input, 'written_at')
            return nil unless val
            return val if Validator.valid_date_input?(val)

            Validator.add_issue(issues, 'written_at', 'custom', 'written_at must be a valid date')
          end
        end
      end
    end
  end
end
