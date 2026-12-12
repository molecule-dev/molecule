# frozen_string_literal: true

require_relative 'bond/proxies'

module Molecule
  # A single registry is shared by Rails initializers, Rack and background jobs.
  module Bond
    class ConfigurationError < StandardError; end

    @lock = Mutex.new
    @providers = {}
    @expected = Set.new
    @config = { strict: false, verbose: false }

    class << self
      def config = @lock.synchronize { @config.dup }

      def configure(**options)
        @lock.synchronize { @config.merge!(options) }
      end

      def bond(type, *args)
        raise ArgumentError unless (1..2).cover?(args.length)

        name, provider = args.length == 1 ? [nil, args.first] : args
        register(type, name, provider)
      end

      def register(type, name, provider)
        return unbond(type) if name.nil? && provider.nil?

        key = [type.to_s, name&.to_s]
        @lock.synchronize do
          if @config[:strict] && @providers.key?(key)
            raise ConfigurationError,
                  "Provider '#{key.compact.join(':')}' is already bonded. Unbond first or disable strict mode."
          end

          @providers[key] = provider
        end
      end

      def get(type, name = nil)
        @lock.synchronize { @providers[[type.to_s, name&.to_s]] }
      end

      def get_all(type)
        @lock.synchronize do
          @providers.each_with_object({}) do |((category, name), provider), entries|
            entries[name] = provider if category == type.to_s && name
          end
        end
      end

      def require(type, name = nil)
        provider = get(type, name)
        return provider if provider

        label = [type, name].compact.join(':')
        args = [type, name].compact.map { |arg| "'#{arg}'" }.join(', ')
        raise ConfigurationError, "No '#{label}' provider bonded. Bond one first using bond(#{args}, provider)."
      end

      def bonded?(type, name = nil)
        @lock.synchronize { @providers.key?([type.to_s, name&.to_s]) }
      end

      def unbond(type, name = nil)
        @lock.synchronize do
          @providers.delete([type.to_s, name&.to_s]) { return false }
          true
        end
      end

      def unbond_all(type)
        @lock.synchronize { @providers.delete_if { |(category, _), _| category == type.to_s } }
      end

      def reset
        @lock.synchronize { @providers.clear }
      end

      alias bond_singleton bond
      alias bond_named bond
      alias get_singleton get
      alias get_named get
      alias get_all_named get_all
      alias require_singleton require
      alias require_named require
      alias unbond_singleton unbond
      alias unbond_named unbond
      alias clear_providers unbond_all

      def expect_bond(type)
        @lock.synchronize { @expected.add(type.to_s) }
      end

      def unexpect_bond(type)
        @lock.synchronize { @expected.delete(type.to_s) }
      end

      def validate_bonds
        missing, named = @lock.synchronize do
          absent = @expected.reject { |type| @providers.key?([type, nil]) }
          absent.partition { |type| @providers.none? { |(category, _), _| category == type } }
        end
        problems = validation_errors(missing, named)
        raise ConfigurationError, problems.join(' ') unless problems.empty?
      end

      private

      def validation_errors(missing, named)
        messages = []
        unless missing.empty?
          messages << "Missing required bond providers: #{missing.join(', ')}. " \
                      'Wire them in setupBonds() before starting the server.'
        end
        messages << named_error(named) unless named.empty?
        messages
      end

      def named_error(named)
        "Bond types expected as singletons but bonded ONLY as named providers: #{named.join(', ')}. " \
          'These ARE wired — the bug is the expectBond() call in the core package for each type, ' \
          'which no setupBonds() wiring can satisfy. Either drop that expectBond() (if the category is named ' \
          'and/or optional) or have its setProvider promote a provider to the singleton.'
      end
    end
  end
end
