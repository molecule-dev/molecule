# frozen_string_literal: true

require 'json'
require 'fileutils'
require 'tempfile'

module Molecule
  # Read and update the CLI's per-project staging environment list.
  class StagingState
    attr_reader :path

    def initialize(project)
      @path = File.join(project, '.molecule', 'staging.json')
    end

    def load
      JSON.parse(File.read(path))
    rescue SystemCallError, JSON::ParserError
      { 'version' => 1, 'environments' => {} }
    end

    def save(state)
      directory = File.dirname(path)
      FileUtils.mkdir_p(directory)
      Tempfile.create('staging', directory) do |file|
        file.write("#{JSON.pretty_generate(state)}\n")
        file.flush
        File.rename(file.path, path)
      end
      nil
    end

    def add_environment(record)
      state = load
      state.fetch('environments')[record.fetch(:slug) { record.fetch('slug') }] = record
      save(state)
    end

    def remove_environment(slug)
      state = load
      state.fetch('environments').delete(slug)
      save(state)
    end

    def environment(slug) = load.fetch('environments')[slug]
    def environments = load.fetch('environments').values

    def allocate_port(start:, finish:)
      used = environments.flat_map { |record| record.fetch('ports').values_at('api', 'app', 'db') }.compact.to_set
      ports = (start..finish).lazy.reject { |port| used.include?(port) }.take(3).to_a
      return %i[api app db].zip(ports).to_h if ports.length == 3

      raise "No free ports available in range #{start}-#{finish}. " \
            "Tear down unused staging environments with 'mlcl stage down'."
    end
  end
end
