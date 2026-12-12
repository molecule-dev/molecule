# frozen_string_literal: true

require 'pathname'
require 'securerandom'

module Molecule
  module Utilities
    module AudioRender
      # Confinement of untrusted file references to configured media and output directories.
      module MediaPaths
        SCHEME_RE = /\A[A-Za-z][A-Za-z0-9+.-]*:/

        module_function

        def traversal_segment?(value)
          value.split(%r{[\\/]}).include?('..')
        end

        def resolve_media_source(source, media_root, label)
          validate_source_string(source, label)
          root = File.expand_path(media_root)
          resolved = Pathname.new(source).absolute? ? File.expand_path(source) : File.expand_path(source, root)
          assert_inside_root(root, resolved, label)
          resolve_real_paths(root, resolved, label)
        end

        def create_output_path(output_dir, extension)
          File.join(File.expand_path(output_dir), "#{SecureRandom.uuid}.#{extension}")
        end

        def validate_source_string(source, label)
          raise TypeError, "#{label} must be a non-empty string" unless source.is_a?(String) && !source.empty?
          raise TypeError, "#{label} must be a path inside the media root, not a URL" if SCHEME_RE.match?(source)
          raise TypeError, "#{label} must not contain '..' segments" if traversal_segment?(source)
        end

        def resolve_real_paths(root, resolved, label)
          real_root = File.realpath(root)
          real_target = File.realpath(resolved)
          assert_inside_root(real_root, real_target, label)
          real_target
        rescue SystemCallError
          raise TypeError, "#{label} must be an existing file inside the media root"
        end

        def assert_inside_root(root, target, label)
          rel = Pathname.new(target).relative_path_from(Pathname.new(root)).to_s
          return unless rel == '.' || rel.empty? || rel.start_with?('..') || Pathname.new(rel).absolute?

          raise TypeError, "#{label} must resolve to a file inside the media root"
        end
      end
    end
  end
end
