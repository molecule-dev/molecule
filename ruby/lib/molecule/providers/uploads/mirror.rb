# frozen_string_literal: true

require 'base64'
require 'tempfile'
require_relative '../../uploads'

module Molecule
  module Providers
    # Mirror identifiers preserve target names across changes in configured order.
    module MirrorIds
      NAME = /\A[A-Za-z0-9_-]{1,32}\z/

      def encode_id(copies)
        pairs = copies.map { |copy| copy.values_at(:target, :id) }
        "mir1.#{Base64.urlsafe_encode64(JSON.generate(pairs), padding: false)}"
      end

      def parse_id(id)
        encoded = /\Amir1\.([a-zA-Z0-9_-]+)\z/.match(id)&.[](1)
        return unless encoded

        pairs = JSON.parse(Base64.urlsafe_decode64(encoded))
        return unless pairs.is_a?(Array) && !pairs.empty?

        decode_pairs(pairs)
      rescue ArgumentError, JSON::ParserError
        nil
      end

      def mirror_id?(id) = !parse_id(id).nil?

      private

      def decode_pairs(pairs)
        names = Set.new
        pairs.map do |pair|
          return nil unless pair.is_a?(Array) && pair.length == 2

          name, id = pair
          return nil unless valid_pair?(name, id) && names.add?(name)

          { target: name, id: }
        end
      end

      def valid_pair?(name, id)
        name.is_a?(String) && NAME.match?(name) && id.is_a?(String) && !id.empty?
      end

      def copies(id)
        parse_id(id) || @stores.keys.map { |name| { target: name, id: } }
      end

      def ordered(id)
        copies(id).sort_by { |copy| @stores.keys.index(copy[:target]) || @stores.size }
      end
    end

    # A required replica failure rolls back every successful write.
    module MirrorWrites
      def upload(fieldname, stream, info)
        Tempfile.create('molecule-mirror', binmode: true) do |file|
          size = IO.copy_stream(stream, file)
          completed = replicate(file, fieldname, info)
          id = encode_id(completed)
          size = [size, *completed.map { |copy| copy[:size] }].max
          { id:, fieldname:, filename: info[:filename].to_s, encoding: info[:encoding],
            mimetype: info[:mimeType], size:, uploaded: true }
        end
      end

      private

      def replicate(file, name, info)
        completed = []
        errors = {}
        @stores.each do |target, store|
          completed << write_copy(target, store, file, name, info)
        rescue StandardError => e
          errors[target] = e
          report(target, 'upload', e)
        end
        settle(completed, errors)
      end

      def write_copy(target, store, file, name, info)
        file.rewind
        item = store.upload(name, file, info)
        { target:, id: item.fetch(:id), size: item[:size] || 0 }
      end

      def settle(completed, errors)
        required = errors.find { |name, _| @required[name] }
        return completed if !required && !completed.empty?

        completed.each do |copy|
          @stores.fetch(copy[:target]).delete_file(copy[:id])
        rescue StandardError => e
          report(copy[:target], 'delete', e)
        end
        raise (required || errors.first).last
      end
    end

    # Reads prefer configured order. Locate distinguishes a missing copy from an unknown one.
    class MirrorUploads
      include MirrorIds
      include MirrorWrites

      def initialize(targets:, on_target_failure: nil)
        raise ArgumentError, 'uploads-mirror: `targets` must list at least one upload provider' if targets.empty?

        @stores = {}
        @required = {}
        @callback = on_target_failure
        targets.each { |target| register(**target) }
      end

      def targets = @required.map { |name, required| { name:, required: } }

      def get_file(id)
        error = nil
        ordered(id).each do |copy|
          store = resolve(copy[:target])
          stream = store.get_file(copy[:id])
          return stream if stream
        rescue StandardError => e
          report(copy[:target], 'get', e)
          error ||= e
        end
        raise error if error
      end

      def locate(id)
        copies(id).map { |copy| copy.merge(present: present(copy)) }
      end

      def delete_file(id)
        each_copy(id, 'delete') { |store, key| store.delete_file(key) }
      end

      def abort_upload(file)
        each_copy(file[:id], 'abort') { |store, key| store.abort_upload(file.merge(id: key)) }
      end

      private

      def register(name:, provider: nil, required: true)
        unless name.is_a?(String) && NAME.match?(name)
          raise ArgumentError, "uploads-mirror: target name #{name.to_json} must match [A-Za-z0-9_-]{1,32}"
        end
        raise ArgumentError, %(uploads-mirror: duplicate target name "#{name}") if @stores.key?(name)
        unless provider.respond_to?(:upload)
          raise ArgumentError,
                %(uploads-mirror: target "#{name}" has no upload provider)
        end

        @stores[name] = provider
        @required[name] = required
      end

      def resolve(name)
        @stores.fetch(name) { raise %(uploads-mirror: the id names target "#{name}", which is not configured) }
      end

      def each_copy(id, operation)
        error = nil
        ordered(id).each do |copy|
          target = copy[:target]
          yield resolve(target), copy[:id]
        rescue StandardError => e
          report(target, operation, e)
          error ||= e if @required.fetch(target, true)
        end
        raise error if error
      end

      def present(copy)
        store = @stores[copy[:target]]
        return 'unknown' unless store.respond_to?(:head_file)

        !store.head_file(copy[:id]).nil?
      rescue StandardError => e
        report(copy[:target], 'head', e)
        'unknown'
      end

      def report(target, operation, error)
        @callback&.call(target:, operation:, error:)
      rescue StandardError
        nil
      end
    end
  end
end
