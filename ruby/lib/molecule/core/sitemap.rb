# frozen_string_literal: true

require_relative '../core'

module Molecule
  # Public interface for @molecule/api-sitemap.
  module Sitemap
    extend Core

    bond_type 'sitemap', error: "Sitemap provider not configured. Bond one first using bond('sitemap', provider)."

    def self.add_url(url)
      provider.add_url(url)
      nil
    end

    def self.generate
      provider.generate
    end

    def self.generate_index(sitemaps)
      provider.generate_index(sitemaps)
    end

    def self.rss(feed)
      provider.rss(feed)
    end

    def self.atom(feed)
      provider.atom(feed)
    end
  end
end
