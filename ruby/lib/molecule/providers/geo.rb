# frozen_string_literal: true

require_relative 'geo/google'
require_relative 'geo/mapbox'
require_relative 'geo/photon'
require_relative 'geo/nominatim'
require_relative 'hosted/maps'

module Molecule
  module Providers
    # Geolocation bonds read configuration only when selected.
    module Geo
      FACTORIES = {
        'geolocation-google' => [:geolocation, -> { Google.from_env }],
        'geolocation-mapbox' => [:geolocation, -> { Mapbox.from_env }],
        'geolocation-nominatim' => [:geolocation, -> { Nominatim.from_env }],
        'geolocation-photon' => [:geolocation, -> { Photon.from_env }],
        'geolocation-molecule' => [:geolocation, -> { Hosted::Maps.new }]
      }.freeze
    end
  end
end
