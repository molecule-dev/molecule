# frozen_string_literal: true

require 'fiddle/import'

module Molecule
  module I18n
    # ICU exposes its stable C API under a version suffix on Linux. Resolve it once, lazily.
    module ICU
      extend Fiddle::Importer

      LIBRARIES = %w[libicui18n.so libicui18n.dylib /usr/lib/libicucore.dylib].freeze
      SIGNATURES = {
        uloc_getDisplayName: 'int (const char*, const char*, void*, int, int*)',
        uplrules_open: 'void* (const char*, int*)',
        uplrules_select: 'int (void*, double, void*, int, int*)',
        ulistfmt_openForType: 'void* (const char*, int, int, int*)',
        ulistfmt_format: 'int (void*, void*, void*, int, void*, int, int*)',
        ureldatefmt_open: 'void* (const char*, void*, int, int, int*)',
        ureldatefmt_format: 'int (void*, double, int, void*, int, int*)',
        udatpg_open: 'void* (const char*, int*)',
        udatpg_getBestPattern: 'int (void*, void*, int, void*, int, int*)',
        udat_open: 'void* (int, int, const char*, void*, int, void*, int, int*)',
        udat_format: 'int (void*, double, void*, int, void*, int*)',
        unum_open: 'void* (int, void*, int, const char*, void*, int*)',
        unum_setAttribute: 'void (void*, int, int)',
        unum_setTextAttribute: 'void (void*, int, void*, int, int*)',
        unum_formatDouble: 'int (void*, double, void*, int, void*, int*)'
      }.merge(%w[uplrules ulistfmt ureldatefmt udatpg udat unum].to_h do |name|
                ["#{name}_close", 'void (void*)']
              end).freeze

      def self.library
        names = LIBRARIES + 99.downto(67).map { |version| "libicui18n.so.#{version}" }
        names.each do |name|
          return Fiddle.dlopen(name)
        rescue Fiddle::DLError
          next
        end
        raise LoadError, 'Locale formatting requires ICU 67 or later'
      end

      def self.suffix(handle)
        ([''] + 99.downto(67).map { |v| "_#{v}" }).find do |ending|
          handle["ulistfmt_openForType#{ending}"]
        rescue Fiddle::DLError
          false
        end || raise(LoadError, 'ICU list formatting is unavailable')
      end

      handle = library
      ending = suffix(handle)
      dlload handle
      SIGNATURES.each do |name, signature|
        actual = "#{name}#{ending}"
        extern signature.sub(' (', " #{actual}(")
        singleton_class.alias_method(name, actual) unless ending.empty?
      end

      def self.check(status)
        code = status.unpack1('i!')
        raise ArgumentError, "ICU formatting failed (#{code})" if code.positive?
      end

      def self.with_formatter(kind, *)
        status = [0].pack('i!')
        opener = kind == :ulistfmt ? :ulistfmt_openForType : "#{kind}_open"
        formatter = public_send(opener, *, status)
        check(status)
        yield formatter
      ensure
        public_send("#{kind}_close", formatter) if formatter && !formatter.null?
      end

      def self.render
        capacity = 128
        loop do
          status = [0].pack('i!')
          buffer = "\0" * (capacity * 2)
          size = yield buffer, capacity, status
          return decode(buffer, size, status) unless status.unpack1('i!') == 15

          capacity = size + 1
        end
      end

      def self.decode(buffer, size, status)
        check(status)
        buffer.byteslice(0, size * 2).force_encoding('UTF-16LE').encode('UTF-8')
      end
    end
  end
end
