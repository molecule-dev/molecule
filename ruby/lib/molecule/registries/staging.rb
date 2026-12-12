# frozen_string_literal: true

require_relative '../bond'

module Molecule
  # Staging uses DNS-safe slugs for branch previews.
  module Staging
    def self.provider=(instance)
      Bond.bond(:staging, instance)
    end

    def self.provider = Bond.get(:staging)
    def self.provider? = Bond.bonded?(:staging)

    def self.branch_to_slug(branch, maximum = 40)
      slug = branch.downcase.delete_prefix('refs/heads/').gsub(/[^a-z0-9]+/, '-').delete_prefix('-').delete_suffix('-')
      slug[...maximum].delete_suffix('-')
    end
  end
end
