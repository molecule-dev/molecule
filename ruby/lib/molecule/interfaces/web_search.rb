# frozen_string_literal: true

require_relative '../interface'

module Molecule
  # Provider selection for @molecule/api-web-search.
  module WebSearch
    extend Interface

    configure_interface 'web-search',
                        missing: 'Web search provider not configured. Bond a web-search ' \
                                 'provider first (e.g. @molecule/api-web-search-brave).'
  end
end
