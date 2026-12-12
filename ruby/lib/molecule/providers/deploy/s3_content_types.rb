# frozen_string_literal: true

module Molecule
  module Providers
    module Deploy
      # Content-Type inference and site-relative path validation for S3 static targets.
      module S3ContentTypes
        MAX_PATH_LENGTH = 800
        CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/
        CONTENT_TYPES = {
          '.html' => 'text/html; charset=utf-8', '.htm' => 'text/html; charset=utf-8',
          '.js' => 'text/javascript; charset=utf-8', '.mjs' => 'text/javascript; charset=utf-8',
          '.cjs' => 'text/javascript; charset=utf-8', '.css' => 'text/css; charset=utf-8',
          '.json' => 'application/json; charset=utf-8', '.webmanifest' => 'application/manifest+json',
          '.map' => 'application/json', '.xml' => 'application/xml',
          '.rss' => 'application/rss+xml', '.atom' => 'application/atom+xml',
          '.txt' => 'text/plain; charset=utf-8', '.md' => 'text/markdown; charset=utf-8',
          '.csv' => 'text/csv; charset=utf-8', '.svg' => 'image/svg+xml',
          '.png' => 'image/png', '.jpg' => 'image/jpeg', '.jpeg' => 'image/jpeg',
          '.gif' => 'image/gif', '.webp' => 'image/webp', '.avif' => 'image/avif',
          '.ico' => 'image/x-icon', '.bmp' => 'image/bmp',
          '.woff' => 'font/woff', '.woff2' => 'font/woff2', '.ttf' => 'font/ttf',
          '.otf' => 'font/otf', '.eot' => 'application/vnd.ms-fontobject',
          '.wasm' => 'application/wasm', '.mp3' => 'audio/mpeg', '.wav' => 'audio/wav',
          '.ogg' => 'audio/ogg', '.mp4' => 'video/mp4', '.webm' => 'video/webm',
          '.pdf' => 'application/pdf', '.zip' => 'application/zip'
        }.freeze

        module_function

        def content_type_for(path, given = nil)
          return given.strip if given.is_a?(String) && !given.strip.empty?

          name = path[((path.rindex('/') || -1) + 1)..]
          dot = name.rindex('.')
          return 'application/octet-stream' unless dot&.positive?

          CONTENT_TYPES.fetch(name[dot..].downcase, 'application/octet-stream')
        end

        def invalid_site_path(path)
          return 'must start with "/"' unless path.is_a?(String) && path.start_with?('/')
          return "is longer than #{MAX_PATH_LENGTH} characters" if path.length > MAX_PATH_LENGTH
          return 'names a directory, not a file' if path.end_with?('/')

          invalid_chars_or_segments(path)
        end

        def invalid_chars_or_segments(path)
          return 'contains a backslash' if path.include?('\\')
          return 'contains a control character' if CONTROL_CHAR_RE.match?(path)

          invalid_segments(path)
        end

        def invalid_segments(path)
          bad = path[1..].split('/', -1).any? { |seg| seg.empty? || seg == '.' || seg == '..' }
          bad ? 'contains an empty, "." or ".." segment' : nil
        end
      end
    end
  end
end
