# frozen_string_literal: true

Gem::Specification.new do |spec|
  spec.name = 'molecule-api'
  spec.version = '0.1.0'
  spec.summary = 'Molecule API runtime for Rack and Rails'
  spec.authors = ['Molecule contributors']
  spec.homepage = 'https://github.com/molecule-dev/molecule'
  spec.license = 'Apache-2.0'
  spec.required_ruby_version = '>= 3.3'
  spec.files = Dir['lib/**/*.rb', 'data/**/*.json']
  spec.require_paths = ['lib']
  spec.add_dependency 'fiddle', '~> 1.1'
  spec.add_dependency 'msgpack', '~> 1.8'
  spec.add_dependency 'nokogiri', '~> 1.19'
  spec.add_dependency 'rack', '~> 3.1'
  spec.metadata['rubygems_mfa_required'] = 'true'
end
