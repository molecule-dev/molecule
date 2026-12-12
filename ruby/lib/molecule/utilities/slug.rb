# frozen_string_literal: true

require 'securerandom'

module Molecule
  # Normalize Unicode before choosing a unique, URL-safe name.
  module Slug
    FOLDS = %w[ß æ œ ø đ ð þ ł ı].zip(%w[ss ae oe o d d th l i]).to_h.freeze

    module_function

    def slugify(text, separator: '-', max_length: 80)
      folded = text.unicode_normalize(:nfkd).gsub(/\p{M}+/, '').downcase.gsub(/[ßæœøđðþłı]/, FOLDS)
      slug = folded.scan(/[a-z0-9]+/).join(separator)
      slug = truncate(slug, max_length, separator) if slug.length > max_length
      slug.delete_suffix(separator)
    end

    def truncate(slug, limit, separator)
      cut = slug[0, limit]
      boundary = cut.rindex(separator)
      boundary && boundary >= limit / 2.0 ? cut[0, boundary] : cut
    end

    def unique_slug(text, fallback: 'item', always_suffix: false, max_numbered: 20, **options, &taken)
      base = slugify(text, **options)
      base = fallback.to_s.empty? ? 'item' : fallback if base.empty?
      separator = options.fetch(:separator, '-')
      suffixes(always_suffix, max_numbered).each do |suffix|
        candidate = [base, suffix].compact.join(separator)
        return candidate unless taken.call(candidate)
      end
      raise ArgumentError, %(No free slug for "#{base}": every candidate was reported taken)
    end

    def suffixes(always_suffix, max_numbered)
      Enumerator.new do |values|
        if always_suffix
          5.times { values << random_suffix }
        else
          values << nil
          2.upto(max_numbered) { |number| values << number }
        end
        10.times { values << (random_suffix + random_suffix) }
      end
    end

    def random_suffix = SecureRandom.random_number(36**6).to_s(36).rjust(6, '0')

    def unique_slug_in_table(table, column, text, exclude_id: nil, **)
      unique_slug(text, **) do |candidate|
        row = Bond.require(:database).find_one(table, column => candidate)
        row && (exclude_id.nil? || row.fetch(:id) != exclude_id)
      end
    end
  end
end
