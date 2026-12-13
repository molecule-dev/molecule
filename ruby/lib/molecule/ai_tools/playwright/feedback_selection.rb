# frozen_string_literal: true

require_relative '../analysis/support'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Preserves caller test-inventory ordering and attaches triggering source paths.
        module FeedbackSelection
          module_function

          def select_feedback_specs(project, changed)
            specs = Array(Analysis::Support.fetch_key(project, :specs))
            sources = Array(changed)
            specs.map { |spec| { spec: spec, sourceFiles: sources.dup } }
          end
        end
      end
    end
  end
end
