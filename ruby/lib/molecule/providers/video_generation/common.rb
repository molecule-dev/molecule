# frozen_string_literal: true

require 'base64'
require 'time'

module Molecule
  module Providers
    module VideoGeneration
      # Shared HTTP/validation error base carrying upstream status and vendor code.
      class VideoError < StandardError
        attr_reader :status, :code

        def initialize(message, status, code = nil)
          @status = status
          @code = code
          super(message)
        end
      end

      # Shared URL, job-id, image-sniffing and numeric helpers for video generation bonds.
      module Common
        DOT_SEGMENT = /\A(?:\.|%2e){1,2}\z/i
        MAX_JS_DATE_MS = 8.64e15

        module_function

        def pollable_id?(value)
          return false unless value.is_a?(String)
          return false if value.include?('?') || value.include?('#')

          value.split('/', -1).none? { |segment| invalid_segment?(segment) }
        end

        def invalid_segment?(segment)
          segment.empty? || DOT_SEGMENT.match?(segment)
        end

        def js_round(value) = (value + 0.5).floor

        def js_num_str(value)
          value.is_a?(Float) && value.finite? && (value % 1).zero? ? value.to_i.to_s : value.to_s
        end

        def non_empty(value) = value.is_a?(String) && !value.empty? ? value : nil

        def iso_from_unix(seconds)
          return nil unless seconds.is_a?(Numeric) && seconds.finite?
          return nil if (seconds * 1000).abs > MAX_JS_DATE_MS

          Time.at(seconds.to_f).utc.iso8601(3)
        end

        def to_bytes(input)
          bytes = decode_image(input)
          { bytes:, mime_type: sniff_mime(bytes) }
        end

        def decode_image(input)
          return input.pack('C*') if input.is_a?(Array)
          return input if input.encoding == Encoding::BINARY

          Base64.decode64(input.to_s.sub(/\Adata:[^;,]+;base64,/, ''))
        end

        def sniff_mime(bytes)
          return 'image/jpeg' if bytes.start_with?("\xFF\xD8\xFF".b)
          return 'image/webp' if bytes.start_with?('RIFF'.b) && bytes.byteslice(8, 4) == 'WEBP'.b

          'image/png'
        end

        def extension_for(mime_type)
          return 'jpg' if mime_type == 'image/jpeg'
          return 'webp' if mime_type == 'image/webp'

          'png'
        end
      end
    end
  end
end
