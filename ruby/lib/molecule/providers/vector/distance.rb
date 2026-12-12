# frozen_string_literal: true

module Molecule
  module Providers
    module Vector
      # Remote databases report distances, whereas the public interface ranks by score.
      module Distance
        private

        def score(distance, metric)
          case metric
          when 'cosine' then 1 - distance
          when 'euclidean' then 1.0 / (1 + distance)
          when 'inner_product' then -distance
          else raise ArgumentError, 'Unsupported distance metric'
          end
        end
      end
    end
  end
end
