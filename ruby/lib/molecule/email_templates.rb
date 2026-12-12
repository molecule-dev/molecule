# frozen_string_literal: true

require 'json'
require_relative 'emails'
require_relative 'i18n'
require_relative 'email_templates/html'

module Molecule
  # The registry overlays translated application templates on the bundled defaults.
  module EmailTemplates
    CATALOG = JSON.parse(File.read(File.expand_path('../../data/default_email_templates.json', __dir__)), freeze: true)
    DEFAULTS = CATALOG.fetch('templates')
    TEMPLATE_KEYS = CATALOG.fetch('keys')
    @overrides = {}
    @lock = Mutex.new

    class << self
      def clear_registry = @lock.synchronize { @overrides.clear }
      def get_template(key) = @lock.synchronize { @overrides.fetch(key) { DEFAULTS[key] } }
      def list_templates = @lock.synchronize { @overrides.merge(DEFAULTS) { |_, old, _| old }.values }

      def register_template(template)
        entry = template.transform_keys(&:to_s).freeze
        @lock.synchronize { @overrides[entry.fetch('key')] = entry }
      end

      def register_templates(templates)
        templates.each { |template| register_template(template) }
      end

      def render_template(template, variables = {}, locale: nil)
        entry = template.transform_keys(&:to_s)
        markers = variables.keys.each_with_index.to_h { |key, index| [key, "xMoleculeValue#{index}Endx"] }
        fields = entry['htmlKey'] ? %i[subject text html] : %i[subject text]
        fields.to_h do |field|
          default = entry["default#{field.capitalize}"] || entry['defaultText']
          translated = I18n.t(entry.fetch("#{field}Key"), markers, default:, locale:)
          [field, fill(translated, variables.values, field)]
        end
      end

      def send_template(key, from:, to:, **options)
        template = get_template(key)
        raise ArgumentError, unknown(key) unless template

        content = render_template(template, options[:variables] || {}, locale: options[:locale])
        metadata = template.slice('subjectKey', 'textKey', 'htmlKey').compact.transform_keys(&:to_sym)
        headers = options.slice(:cc, :bcc, :replyTo).compact
        Emails.send_mail(from:, to:, **content, **headers, **metadata)
      end

      private

      def unknown(key)
        I18n.t('emailTemplates.error.unknownTemplate', { key: },
               default: 'sendTemplate: no template registered with key "{{key}}".')
      end

      def fill(template, values, field)
        template.gsub(/\{\{\s*\w+\s*\}\}/, '').gsub(/xMoleculeValue(\d+)Endx/) do
          match = Regexp.last_match
          value = shown(values[match[1].to_i])
          field == :html ? Html.write(value, match.pre_match) : value
        end
      end

      def shown(value)
        case value
        when nil then ''
        when Hash, Array then JSON.generate(value)
        else I18n.stringify(value)
        end
      rescue JSON::GeneratorError
        I18n.stringify(value)
      end
    end
  end
end
