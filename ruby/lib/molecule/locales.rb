# frozen_string_literal: true

require 'json'

module Molecule
  # The public keys are TypeScript export names, including zhTW for zh-TW.
  module Locales
    DIRECTORY = File.expand_path('../../data/locale_catalogs', __dir__)
    FILES = Dir.glob('*.json', base: DIRECTORY).to_h { |file| [File.basename(file, '.json'), file] }.freeze

    def self.load(package)
      file = FILES.fetch(package.delete_prefix('@molecule/api-locales-'))
      catalog = JSON.parse(File.read(File.join(DIRECTORY, file), encoding: 'UTF-8'), freeze: true)
      catalog.values.to_h { |entry| [entry.fetch('export'), entry.fetch('messages')] }.freeze
    end
  end
end
