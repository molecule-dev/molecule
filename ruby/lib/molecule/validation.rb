# frozen_string_literal: true

module Molecule
  # Structural validation shared by routes and resource adapters.
  module Validation
    STANDARD = /\A[0-9a-f]{8}-[0-9a-f]{4}-[0-8][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}\z/i
    UUID = /#{STANDARD}|\Affffffff-ffff-ffff-ffff-ffffffffffff\z/i
    EMAIL = /\A[^\s@]+@[^\s@]+\.[^\s@]+\z/
    ATOM = /[^<>()\[\]\\.,;:\s@"]+/
    HOST = /(?:\[?(?:\d{1,3}\.){3}\d{1,3}\]?|(?:[a-zA-Z0-9-]+\.)+[a-zA-Z]{2,})/
    STRICT = /\A(?:#{ATOM}(?:\.#{ATOM})*|".+")@#{HOST}\z/

    def self.uuid?(value) = !value.nil? && UUID.match?(value.to_s)
    def self.email?(value, strict: false) = !value.nil? && (strict ? STRICT : EMAIL).match?(value.to_s)
    def self.validate(schema, data) = schema.parse(data)
    def self.safe_parse(schema, data) = schema.safe_parse(data)

    def self.get_valid_props(name:, schema:, props:)
      result = safe_parse(schema, props).transform_keys(&:to_sym)
      return result.fetch(:data) if result.fetch(:success)

      err = result.fetch(:error).transform_keys(&:to_sym)
      errors = err.fetch(:issues).map do |raw|
        issue = raw.transform_keys(&:to_sym)
        "#{name}.#{issue.fetch(:path).join('.')}: #{issue.fetch(:message)}"
      end
      raise ArgumentError, errors.join(', ')
    end
  end
end
