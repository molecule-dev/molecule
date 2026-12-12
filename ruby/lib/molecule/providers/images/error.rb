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
    end
  end
end
