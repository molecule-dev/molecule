# frozen_string_literal: true

require 'json'

module Molecule
  module Core
    module AiTools
      module Playwright
        # Generates the self-contained Node supervisor for disposable Playwright feedback processes.
        module FeedbackProcess
          module_function

          def feedback_process_source(config)
            "(#{SUPERVISOR_FN})(require,#{JSON.generate(config)});\n"
          end
        end
      end
    end
  end
end

require_relative 'feedback_process/supervisor_body'
