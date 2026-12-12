# frozen_string_literal: true

require_relative '../validator'

module Molecule
  module Resources
    module MessagingBooking
      module EventType
        # Event type and availability schemas.
        module Validation
          LOCATION_KINDS = %w[video phone in_person custom].freeze
          SLUG = /\A[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\z/

          module_function

          def parse_event_type(raw, required: true)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parse_catalog_fields(parser, required:)
            parse_scheduling_fields(parser)
            parser.result
          end

          def parse_catalog_fields(parser, required:)
            parser.str('name', required:, min: 1, max: 120)
            parser.str('slug', required:, min: 1, max: 80, regex: SLUG, regex_msg: 'slug must be lowercase kebab-case')
            parser.str('description', max: 2000, nullable: true)
            parser.enum('location_kind', LOCATION_KINDS)
            parser.any('location_value')
            parser.str('color', max: 40, nullable: true)
            parser.bool('is_active')
            parser.int('position')
          end

          def parse_scheduling_fields(parser)
            parser.int('duration_minutes', min: 5, max: 480)
            parser.int('buffer_before_minutes', min: 0, max: 240)
            parser.int('buffer_after_minutes', min: 0, max: 240)
            parser.int('min_notice_minutes', min: 0, max: 10_080)
            parser.int('max_per_day', min: 1, max: 100, nullable: true)
            parser.bool('requires_confirmation')
          end

          def parse_date(raw)
            parser = SchemaParser.new(raw)
            if parser.valid_object?
              parser.str('date', required: true, regex: DateSupport::DATE_ONLY_RE,
                                 regex_msg: 'date must be YYYY-MM-DD', calendar_date: true)
            end
            parser.result
          end

          def parse_rules(raw)
            return invalid_rules(raw) unless raw.is_a?(Array)

            issues = []
            entries = raw.map { |rule| parse_rule(rule) }
            entries.each_with_index do |entry, index|
              issues.concat(Validator.prefix_issues(entry[:issues], index.to_s)) unless entry[:success]
            end
            issues.empty? ? { success: true, data: entries.map { |entry| entry[:data] } } : { success: false, issues: }
          end

          def invalid_rules(raw)
            issues = []
            Validator.invalid_type(issues, '', 'array', { 'rules' => raw }, 'rules')
            { success: false, issues: }
          end

          def parse_rule(raw)
            parser = SchemaParser.new(raw)
            return parser.result unless parser.valid_object?

            parser.int('day_of_week', required: true, min: 0, max: 6)
            parser.int('start_minute', required: true, min: 0, max: 1439)
            parser.int('end_minute', required: true, min: 0, max: 1440)
            parser.str('timezone', required: true, min: 1, max: 80)
            validate_rule_range(parser)
            parser.result
          end

          def validate_rule_range(parser)
            start_minute, end_minute = parser.data.values_at('start_minute', 'end_minute')
            return unless start_minute && end_minute && end_minute <= start_minute

            Validator.add_issue(parser.issues, 'end_minute', 'custom', 'end_minute must be greater than start_minute')
          end
        end
      end
    end
  end
end
