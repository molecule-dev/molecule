# frozen_string_literal: true

module Molecule
  module Providers
    module ProjectArchive
      # Canonical path normalization, collision keys, and safety checks for tar entries & archive parts.
      module TarPath
        SEPARATORS = %r{[/\\]}
        MAX_DESCRIBED_PATH_LENGTH = 120
        DRIVE_RE = %r{\A[a-zA-Z]:[/\\]?}

        module_function

        def segments_of(path) = path.split(SEPARATORS, -1)

        def normalize_part_path(path)
          raw = segments_of(path)
          segments = raw.map(&:strip).reject(&:empty?)
          normalized = segments.join('/')
          { path: normalized, segments:, changed: normalized != path, rawSegments: raw }
        end

        def path_collision_key(path)
          normalize_part_path(path)[:path].unicode_normalize(:nfc).downcase
        end

        def describe_path(path)
          escaped = +''
          truncated = false
          path.each_char do |char|
            rendered = escape_char(char)
            break (truncated = true) if escaped.length + rendered.length > MAX_DESCRIBED_PATH_LENGTH

            escaped << rendered
          end
          truncated ? "#{escaped}..." : escaped
        end

        def escape_char(char)
          code = char.ord
          code < 0x20 || code == 0x7f ? format('\\x%02x', code) : char
        end

        def assert_safe_path(path, label)
          check_path_basics!(path, label)
          model = normalize_part_path(path)
          check_segments!(path, label, model[:rawSegments])
          check_canonical!(path, label, model)
        end

        def check_path_basics!(path, label)
          raise "Invalid #{label}: the path is empty." unless path.is_a?(String) && !path.empty?
          raise "Invalid #{label} \"#{describe_path(path)}\": paths must not contain NUL bytes." if path.include?("\0")
          if path.start_with?('/', '\\')
            raise "Unsafe #{label} \"#{describe_path(path)}\": absolute paths are rejected."
          end
          return unless DRIVE_RE.match?(path)

          raise "Unsafe #{label} \"#{describe_path(path)}\": drive-qualified paths are rejected."
        end

        def check_segments!(path, label, segments)
          if segments.all? { |s| ['.', ''].include?(s) }
            raise "Invalid #{label} \"#{describe_path(path)}\": the path names no file (it is \".\" or empty)."
          end

          check_traversal_and_dots!(path, label, segments)
          check_padded_segments!(path, label, segments)
        end

        def check_traversal_and_dots!(path, label, segments)
          if segments.include?('..')
            raise "Unsafe #{label} \"#{describe_path(path)}\": paths containing a \"..\" segment are rejected " \
                  '(path traversal).'
          end

          segments.each { |seg| check_dot_or_empty!(path, label, seg) }
        end

        def check_dot_or_empty!(path, label, seg)
          if seg == '.'
            raise "Unsafe #{label} \"#{describe_path(path)}\": paths containing a \".\" segment are rejected " \
                  '(ambiguous on restore).'
          elsif seg.empty?
            raise "Unsafe #{label} \"#{describe_path(path)}\": paths containing an empty segment are rejected " \
                  '(ambiguous on restore).'
          end
        end

        def check_padded_segments!(path, label, segments)
          segments.each do |seg|
            next if seg == seg.strip

            raise "Unsafe #{label} \"#{describe_path(path)}\": the segment \"#{describe_path(seg)}\" is padded " \
                  'with whitespace, which is rejected. Windows and macOS strip a trailing space, so ".env " ' \
                  'IS ".env" there — a padded segment is a different string to a matching rule and the same ' \
                  'file to the filesystem.'
          end
        end

        def check_canonical!(path, label, model)
          raise TarPathMessages.backslash(path, label, model[:path]) if path.include?('\\')
          return unless model[:changed]

          raise TarPathMessages.non_canonical(path, label, model[:path])
        end

        def check_collision!(seen, path, duplicate:)
          key = path_collision_key(path)
          prev = seen[key]
          raise TarPathMessages.collision(path, prev, duplicate) if prev

          seen[key] = path
        end
      end

      # Long diagnostic error messages for tar path safety and collision checks.
      module TarPathMessages
        module_function

        def backslash(path, label, canonical)
          "Unsafe #{label} \"#{TarPath.describe_path(path)}\": paths must use \"/\" as their separator, and this " \
            "one contains a backslash. It is REJECTED rather than folded to \"#{TarPath.describe_path(canonical)}\", " \
            'because the path you send and the path the manifest records must be identical. (A "\\" that ' \
            'some rules read as a separator and others as an ordinary character is how "config\\.env" ' \
            'was archived past the secrets refusal.)'
        end

        def non_canonical(path, label, canonical)
          "Unsafe #{label} \"#{TarPath.describe_path(path)}\": it is not canonical — it normalises to " \
            "\"#{TarPath.describe_path(canonical)}\". A path is REJECTED rather than rewritten, so the caller's " \
            'path and the stored path are always the same string.'
        end

        def collision(path, prev, duplicate)
          if duplicate
            "Duplicate tar entry path \"#{TarPath.describe_path(path)}\": it collides with " \
              "\"#{TarPath.describe_path(prev)}\" after Unicode/case normalisation, so restoring both would " \
              'overwrite one with the other.'
          else
            "Corrupt tar archive: duplicate entry path \"#{TarPath.describe_path(path)}\" collides with " \
              "\"#{TarPath.describe_path(prev)}\" after Unicode/case normalisation."
          end
        end
      end
    end
  end
end
