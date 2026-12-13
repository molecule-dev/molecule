# frozen_string_literal: true

require 'json'

module Molecule
  module Providers
    module MediaStreaming
      # Path-component and local-input validation helpers matching @molecule/api-media-streaming-hls.
      module Validate
        SAFE_COMPONENT = /\A[A-Za-z0-9._-]+\z/
        URL_SCHEME_PREFIX = /\A[a-z][a-z0-9+.-]*:/i

        module_function

        def assert_safe_path_component(value, label)
          if !value.is_a?(String) || value.empty? || %w[. ..].include?(value) ||
             value.include?("\0") || !SAFE_COMPONENT.match?(value)
            raise ArgumentError, "Invalid #{label}: must be a non-empty path component matching " \
                                 "[A-Za-z0-9._-] (got #{JSON.generate(value)})"
          end

          value
        end

        def assert_segment_index(index)
          unless index.is_a?(Integer) && index >= 0
            raise ArgumentError, "Invalid segment index: must be a non-negative integer (got #{JSON.generate(index)})"
          end

          index
        end

        def resolve_within_base(base, *parts)
          resolved_base = File.expand_path(base)
          resolved = File.expand_path(File.join(resolved_base, *parts))
          prefix = resolved_base.end_with?(File::SEPARATOR) ? resolved_base : "#{resolved_base}#{File::SEPARATOR}"
          unless resolved == resolved_base || resolved.start_with?(prefix)
            raise ArgumentError, "Resolved path escapes the output directory: #{JSON.generate(resolved)}"
          end

          resolved
        end

        def assert_local_input_path(input_path)
          if input_path.include?('://') || URL_SCHEME_PREFIX.match?(input_path) || !absolute_path?(input_path)
            raise ArgumentError, 'Invalid media input: string inputs must be local absolute file paths ' \
                                 "(got #{JSON.generate(input_path)}). Fetch remote media yourself (with an SSRF " \
                                 'guard) and pass a Buffer instead — ffmpeg URLs are rejected to prevent ' \
                                 'server-side request forgery.'
          end

          input_path
        end

        def absolute_path?(path) = path.start_with?('/')
      end
    end
  end
end
