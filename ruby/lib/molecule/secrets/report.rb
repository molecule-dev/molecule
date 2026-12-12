# frozen_string_literal: true

module Molecule
  # User-facing configuration reports expose availability and setup instructions only.
  module Secrets
    # Structured service-unavailable error for disabled capabilities.
    class NotConfigured < StandardError
      def status_code = 503
      def error_key = 'config.notConfigured'
    end

    def self.config_not_configured_error(key, capability = nil)
      entry = definition(key) || {}
      suffix = capability.to_s.empty? ? '' : " — #{capability} is disabled"
      parts = ["#{key} is not set#{suffix}.", entry[:description]]
      parts << "Get it at #{entry[:helpUrl]} and add it to api/.env." if entry[:helpUrl]
      NotConfigured.new(parts.compact.join(' '))
    end

    def self.build_config_report(keys = nil)
      entries = definitions(keys).map { |definition| report_entry(definition) }
      missing = entries.select { |entry| entry[:status] == 'missing' }
      required, optional = missing.partition { |entry| entry[:required] }
      { ok: required.empty?, entries:, missingRequired: required, missingOptional: optional }
    end

    def self.log_config_report(report)
      required = report.fetch(:missingRequired)
      optional = report.fetch(:missingOptional)
      required.each { |entry| log_required(entry) }
      names = optional.map { |entry| entry.fetch(:key) }
      Bond.logger.info("config: optional secrets not set: #{names.join(', ')}") unless names.empty?
      log_summary(report, required)
      report
    end

    def self.log_summary(report, required)
      total = report.fetch(:entries).size
      suffix = report[:ok] ? '' : " — #{required.size} required missing (see warnings above)"
      Bond.logger.info("config: #{total - required.size}/#{total} registered secrets configured#{suffix}")
    end

    def self.log_required(entry)
      hint = entry[:helpUrl] ? " (get it at #{entry[:helpUrl]})" : ''
      description = entry[:description] || 'required by an installed integration'
      Bond.logger.warn("config: #{entry[:key]} is not set — #{description}#{hint}")
    end

    def self.report_entry(definition)
      key = definition.fetch(:key)
      status = definition.key?(:default) ? 'default' : 'missing'
      status = 'set' unless resolve_value(key).to_s.empty?
      definition.slice(:key, :description, :helpUrl).merge(status:, required: definition[:required] != false)
    end

    def self.resolve_value(key)
      get(key) || ENV.fetch(key, nil)
    rescue StandardError
      Bond.logger.debug("config report: provider lookup failed for #{key}; using process.env")
      ENV.fetch(key, nil)
    end
  end
end
