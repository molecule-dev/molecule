# frozen_string_literal: true

require_relative 'front_matter'

module Molecule
  module Providers
    module Content
      # Directory traversal and sorting helpers for Markdown content loading.
      module DirectoryLoader
        module_function

        def assert_directory!(dir)
          info = File.stat(dir)
          raise ValidationError.new(dir, 'content path is not a directory') unless info.directory?
        rescue SystemCallError => e
          raise ValidationError.new(dir, "content directory cannot be read: #{e.message}")
        end

        def list_files(dir, extensions, recursive)
          Dir.children(dir).each_with_object([]) do |entry, out|
            full = File.join(dir, entry)
            if File.directory?(full)
              out.concat(list_files(full, extensions, recursive)) if recursive
            elsif extensions.include?(File.extname(entry).downcase)
              out << full
            end
          end
        end

        def check_duplicate_slug!(seen, slug, path)
          other = seen[slug]
          raise ValidationError.new(path, %(slug "#{slug}" is already used by #{other})) if other

          seen[slug] = path
        end

        def sort_records(records)
          records.sort do |left, right|
            left_date = left[:date] || ''
            right_date = right[:date] || ''
            left_date == right_date ? (left[:slug] <=> right[:slug]) : (right_date <=> left_date)
          end
        end
      end

      # Markdown-files content provider with YAML front matter validation and directory loading.
      class Markdown
        SLUG_RE = /\A[a-z0-9][a-z0-9-]*\z/
        DEFAULT_EXTENSIONS = %w[.md .markdown].freeze

        def initialize(**config)
          @extensions = (config[:extensions] || DEFAULT_EXTENSIONS).map(&:downcase)
          @recursive = config.fetch(:recursive, true)
          @slug_from = opt_val(config, :slug_from, :slugFrom, 'frontMatter')
          @draft_field = opt_val(config, :draft_field, :draftField, 'draft')
          @date_field = opt_val(config, :date_field, :dateField, 'date')
        end

        def opt_val(config, snake, camel, fallback) = config[snake] || config[camel] || fallback

        def name = 'markdown'

        def parse(input, options = nil)
          opts = options || {}
          path = fetch(input, :path)
          parts = FrontMatter.split(fetch(input, :source), path)
          front_matter = parts[:yaml].nil? ? {} : FrontMatter.parse(parts[:yaml], path)
          validate_required!(front_matter, path, opts)
          build_record(path, front_matter, parts[:body])
        end

        def read_directory(dir, options = nil)
          opts = options || {}
          DirectoryLoader.assert_directory!(dir)
          DirectoryLoader.sort_records(load_records(dir, opts))
        end

        private

        def validate_required!(front_matter, path, opts)
          fields = opts[:requiredFields] || opts[:required_fields] || []
          fields.each do |field|
            val = front_matter[field.to_s]
            next unless val.nil? || (val.is_a?(String) && val.strip.empty?)

            raise ValidationError.new(path, %(required front-matter field "#{field}" is missing or empty))
          end
        end

        def build_record(path, front_matter, body)
          slug = resolve_slug(path, front_matter)
          draft = resolve_draft(path, front_matter)
          record = { slug:, path:, frontMatter: front_matter, body:, draft: }
          date = FrontMatter.normalize_date(front_matter[@date_field], path, @date_field)
          record[:date] = date unless date.nil?
          record[:title] = front_matter['title'] if front_matter['title'].is_a?(String)
          record
        end

        def resolve_slug(path, front_matter)
          slug = File.basename(path, File.extname(path)).downcase
          if @slug_from == 'frontMatter' && front_matter.key?('slug')
            fm_slug = front_matter['slug']
            raise ValidationError.new(path, 'slug must be a string') unless fm_slug.is_a?(String)

            slug = fm_slug
          end
          validate_slug!(path, slug)
        end

        def validate_slug!(path, slug)
          return slug if SLUG_RE.match?(slug)

          raise ValidationError.new(
            path,
            %(slug "#{slug}" is not lowercase letters, digits and hyphens starting with a letter or digit)
          )
        end

        def resolve_draft(path, front_matter)
          return false unless front_matter.key?(@draft_field)

          raw = front_matter[@draft_field]
          return raw if [true, false].include?(raw)

          raise ValidationError.new(path, "#{@draft_field} must be true or false")
        end

        def load_records(dir, opts)
          include_drafts = opts[:includeDrafts] || opts[:include_drafts]
          seen = {}
          DirectoryLoader.list_files(dir, @extensions, @recursive).sort.each_with_object([]) do |path, records|
            record = parse({ source: File.read(path, encoding: 'UTF-8'), path: }, opts)
            DirectoryLoader.check_duplicate_slug!(seen, record[:slug], path)
            records << record unless record[:draft] && !include_drafts
          end
        end

        def fetch(hash, key) = hash.key?(key) ? hash[key] : hash[key.to_s]
      end
    end
  end
end
