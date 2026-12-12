# frozen_string_literal: true

require 'base64'
require 'time'
require_relative 'bulk'
require_relative '../http'

module Molecule
  module Providers
    module Sms
      # Validate lazily, allowing application boot before secrets are loaded.
      class Base
        include SmsBulk

        def initialize(http: HTTP.new, **config)
          @http = http
          @config = config
        end

        def send(to, message, options = nil)
          credentials
          options ||= {}
          from = options[:from] || @config[:default_from] || ENV.fetch("#{self.class::PREFIX}_FROM_NUMBER", nil)
          if from.to_s.empty?
            raise 'SMS sender number is required. Set config.defaultFrom, ' \
                  "#{self.class::PREFIX}_FROM_NUMBER, or options.from."
          end

          deliver(to, message, from, options)
        end

        private

        def credential(key, field)
          variable = "#{self.class::PREFIX}_#{key.to_s.upcase}"
          value = @config[key] || ENV.fetch(variable, nil)
          raise "#{self.class::NAME} #{field} is required. Set config.#{field} or #{variable}." if value.to_s.empty?

          value
        end
      end
    end
  end
end
