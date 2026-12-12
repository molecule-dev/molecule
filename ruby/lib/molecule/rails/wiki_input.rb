# frozen_string_literal: true

require_relative 'resource_input'

module Molecule
  # Wiki request schemas discard unrecognized keys, including space changes on update.
  class WikiInput < ResourceInput
    PATTERN = '^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$'

    def query
      field('space_id', :uuid)
      field('parent_id', :uuid, nullable: true)
      field('is_published', :string_boolean)
      field('q', :string, min: 1, max: 200)
    end

    def write(create:)
      field('space_id', :uuid, required: true) if create
      field('parent_id', :uuid, nullable: true)
      field('slug', :slug)
      field('title', :string, min: 1, max: 255, required: create)
      field('body', :string, max: 500_000)
      field('position', :integer, min: -2_147_483_648, max: 2_147_483_647)
      field('is_published', :boolean)
    end

    def slug(key, value)
      return unless string(key, value, min: 1, max: 120)

      unless /\A[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\z/.match?(value)
        issue(key, 'invalid_format', "Invalid string: must match pattern /#{PATTERN}/")
      end
      value
    end
  end
end
