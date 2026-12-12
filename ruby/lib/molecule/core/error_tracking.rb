# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Reporting failures never interrupt the operation being observed.
  module ErrorTracking
    extend Core

    bond_type 'error-tracking', required: false,
                                error: 'Error tracking provider not configured. ' \
                                       "Bond one first using bond('error-tracking', provider)."
    optional_provider

    def self.capture_exception(error, context = nil)
      get_optional_provider&.capture_exception(error, context)
    rescue StandardError => e
      report('captureException', e)
    end

    def self.capture_message(message, level = nil, context = nil)
      get_optional_provider&.capture_message(message, level, context)
    rescue StandardError => e
      report('captureMessage', e)
    end

    def self.report(operation, error)
      Bond.logger.warn("error-tracking: #{operation} failed — the report was not delivered", { error: })
      nil
    end
    private_class_method :report

    def self.scope_user(user)
      current = get_optional_provider
      current.set_user(user) if current.respond_to?(:set_user)
      nil
    rescue StandardError => e
      Bond.logger.warn('error-tracking: setUser failed — user scoping was not applied', { error: e })
      nil
    end

    def self.flush(timeout = nil)
      current = get_optional_provider
      return true unless current.respond_to?(:flush)

      current.flush(timeout)
    rescue StandardError => e
      Bond.logger.warn('error-tracking: flush failed — buffered reports may be lost', { error: e })
      false
    end
  end
end
