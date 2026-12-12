# frozen_string_literal: true

module Molecule
  module Providers
    module Images
      # Preserve numeric HTTP status separately from the optional vendor code.
      class ImageError < StandardError
        attr_reader :status, :code

        def initialize(message, status, code = nil)
          @status = status
          @code = code&.to_s
          super(message)
        end
      end

      # Tagged configuration error matching Molecule's configNotConfiguredError.
      class ConfigNotConfiguredError < RuntimeError
        attr_reader :status_code, :error_key

        def initialize(message)
          @status_code = 503
          @error_key = 'config.notConfigured'
          super
        end
      end
    end
  end
end
