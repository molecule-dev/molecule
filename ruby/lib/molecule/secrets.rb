# frozen_string_literal: true

require 'json'
require_relative 'bond'

module Molecule
  # Registry entries contain descriptions and validation rules. Reports never include secret values.
  module Secrets
    DATA = JSON.parse(
      File.read(File.expand_path('../../data/secret_definitions.json', __dir__), encoding: 'UTF-8'), freeze: true
    )
    @definitions = DATA.fetch('common').transform_values { |entry| entry.transform_keys(&:to_sym).freeze }
    @provisioners = {}
    @mutex = Mutex.new

    def self.register_package(package)
      register_secrets(DATA.fetch('packages').fetch(package, []))
    end

    def self.register_secrets(entries)
      entries.each { |entry| register_secret(entry) }
    end

    def self.register_secret(entry)
      definition = entry.transform_keys(&:to_sym).freeze
      @mutex.synchronize { @definitions[definition.fetch(:key)] = definition }
    end

    def self.definition(key) = @mutex.synchronize { @definitions[key] }

    def self.definitions(keys = nil)
      @mutex.synchronize { keys ? @definitions.values_at(*keys).compact : @definitions.values }
    end

    def self.register_provisioner(instance)
      name = instance.service
      @mutex.synchronize { @provisioners[name] = instance }
    end

    def self.provisioners = @mutex.synchronize { @provisioners.values }
    def self.provisioner(name) = @mutex.synchronize { @provisioners[name] }

    def self.provisioner_for(key)
      provisioners.find { |service| service.secrets.any? { |definition| definition[:key] == key } }
    end

    def self.provider=(instance)
      Bond.bond(:secrets, instance)
    end

    def self.provider = Bond.get(:secrets)
    def self.provider? = Bond.bonded?(:secrets)

    def self.get(key)
      adapter = provider
      adapter ? adapter.get(key) : ENV.fetch(key, nil)
    end

    def self.get_many(keys)
      adapter = provider
      adapter ? adapter.get_many(keys) : keys.to_h { |key| [key, ENV.fetch(key, nil)] }
    end

    def self.get_required(key)
      value = get(key)
      raise KeyError, "Required secret '#{key}' is not set. Check your environment configuration." if value.to_s.empty?

      value
    end

    def self.validate(entries)
      entries.map do |definition|
        key = definition.fetch(:key)
        value = get(key)
        error = problem(definition, key, value)
        { key:, valid: error.nil?, value: value.to_s.empty? ? nil : '***', error: }.compact
      end
    end

    def self.problem(definition, key, value)
      if value.to_s.empty?
        return "Required secret '#{key}' is not set" unless definition[:required] == false
      elsif definition[:pattern] && !Regexp.new(definition[:pattern], timeout: 1).match?(value)
        return "Secret '#{key}' does not match expected pattern"
      end
      nil
    end

    def self.configured?(entries) = validate(entries).all? { |entry| entry[:valid] }

    def self.sync_to_env(keys)
      adapter = provider
      return unless adapter
      return adapter.sync_to_env(keys) if adapter.respond_to?(:sync_to_env)

      adapter.get_many(keys).each { |key, value| ENV[key] = value unless value.nil? }
    end

    def self.resolve_all(keys = nil)
      keys ||= definitions.map { |definition| definition.fetch(:key) }
      sync_to_env(keys) unless keys.empty?
    end
  end
end

require_relative 'secrets/report'
