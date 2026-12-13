# frozen_string_literal: true

require 'nokogiri'
require_relative 'fx'

module Molecule
  module Providers
    module Markets
      # The European Central Bank publishes only business-day snapshots.
      class Ecb < Fx
        URL = 'https://www.ecb.europa.eu/stats/eurofxref'
        LABEL = 'ECB'

        def self.parse_ecb_xml(xml)
          raise 'ECB XML cannot contain a DTD' if xml.include?('<!DOCTYPE')

          document = Nokogiri::XML(xml) { |config| config.strict.nonet }
          cubes = document.remove_namespaces!.xpath('/Envelope/Cube/Cube')
          raise 'ECB XML did not contain any dated <Cube> nodes' if cubes.empty?

          cubes.map { |cube| snapshot(cube) }.sort_by { |row| row[:asOf] }.reverse
        end

        def self.snapshot(cube)
          rates = { 'EUR' => 1 }
          cube.xpath('Cube').each do |leaf|
            rate = Float(leaf['rate'], exception: false)
            rates[leaf['currency']] = rate if rate && !leaf['currency'].to_s.empty?
          end
          { asOf: Time.iso8601("#{cube['time']}T00:00:00Z").iso8601(3), rates: }
        rescue ArgumentError
          raise "ECB feed contained an invalid date: #{cube['time']}"
        end

        def list_supported_currencies = latest.fetch(:rates).keys.sort

        private

        def fetch_latest = feed(@options.fetch(:daily_path, 'eurofxref-daily.xml')).first

        def historical(date)
          snapshot = latest
          return snapshot if key(snapshot[:asOf]) == date

          cached(date) || lookup(date)
        end

        def lookup(date)
          rows = feed(@options.fetch(:historical_path, 'eurofxref-hist-90d.xml'))
          match = rows.find { |row| key(row[:asOf]) <= date }
          raise "ECB historical feed has no snapshot at or before #{date} (90-day window only)" unless match

          rows.each { |row| store(key(row[:asOf]), row) }
          match
        end

        def feed(path)
          self.class.parse_ecb_xml(fetch_text("#{@url}/#{path}", 'application/xml, text/xml'))
        rescue Molecule::HTTP::Error => e
          raise unless e.response

          raise "ECB feed request failed with status #{e.response[:status]}", cause: nil
        end
      end
    end
  end
end
