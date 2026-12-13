# frozen_string_literal: true

require 'base64'
require_relative 'names'

module Molecule
  module Providers
    module CodeSandbox
      module FlyioSprites
        SPRITES_ACCESS_SHIM_PATH = '/etc/mol/sprites-access-shim.cjs'
        SPRITES_URL_SUFFIX = '.sprites.app'

        SPRITES_ACCESS_SHIM_SOURCE = <<~JS
          // Sprites access(2) EACCES workaround — REMOVE when Fly fixes cold-restore.
          //
          // Platform bug (docs/sprites-cold-restore-bug-report.md, molecule-workspace):
          // after a sprite rehydrates from cold storage, access(2) returns EACCES for
          // paths written before the sleep while stat/read/readdir all succeed. Node's
          // fs.existsSync/fs.accessSync sit on access(2), so Vite's boot check (and any
          // existsSync-gated tool) dies on every rehydrated sandbox. This preload falls
          // back to stat(2) for existence checks. Permission checks use the original
          // access(2) decision.
          'use strict'
          const fs = require('fs')

          const origAccessSync = fs.accessSync
          const origAccess = fs.access
          const origPromisesAccess = fs.promises.access
          const origExistsSync = fs.existsSync

          const isBuggedEacces = (err) => !!err && err.code === 'EACCES'
          const isExistenceCheck = (mode) => mode == null || mode === fs.constants.F_OK

          fs.accessSync = function accessSync(path, mode) {
            try {
              return origAccessSync.call(fs, path, mode)
            } catch (err) {
              if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
              fs.statSync(path) // throws (e.g. ENOENT) when the path is genuinely absent
              return undefined
            }
          }

          fs.access = function access(path, mode, callback) {
            if (typeof mode === 'function') {
              callback = mode
              mode = undefined
            }
            origAccess.call(fs, path, mode, (err) => {
              if (!isBuggedEacces(err) || !isExistenceCheck(mode)) return callback(err)
              fs.stat(path, (statErr) => callback(statErr ? err : null))
            })
          }

          fs.promises.access = async function access(path, mode) {
            try {
              return await origPromisesAccess.call(fs.promises, path, mode)
            } catch (err) {
              if (!isBuggedEacces(err) || !isExistenceCheck(mode)) throw err
              await fs.promises.stat(path) // rethrows when genuinely absent
              return undefined
            }
          }

          fs.existsSync = function existsSync(path) {
            // existsSync swallows the bugged EACCES into a plain false — double-check
            // with stat before agreeing that the path is missing.
            if (origExistsSync.call(fs, path)) return true
            try {
              fs.statSync(path)
              return true
            } catch {
              return false
            }
          }
        JS

        # Builds /etc/mol/env and the single-round-trip platform setup shell command.
        module AccessShim
          module_function

          def build_platform_env(env, extra_vite_hosts = nil)
            base = (env || {}).transform_keys(&:to_s)
            vite_hosts = [SPRITES_URL_SUFFIX, *Array(extra_vite_hosts)]
            node_options = merge_node_options(base['NODE_OPTIONS'])
            base.merge('VITE_ALLOWED_HOSTS' => vite_hosts.join(','), 'NODE_OPTIONS' => node_options)
          end

          def merge_node_options(existing)
            shim_require = "--require #{SPRITES_ACCESS_SHIM_PATH}"
            caller_opts = existing.to_s.strip
            return caller_opts if caller_opts.include?(SPRITES_ACCESS_SHIM_PATH)

            [caller_opts, shim_require].reject(&:empty?).join(' ')
          end

          def platform_setup_command(platform_env)
            shim_b64 = Base64.strict_encode64(SPRITES_ACCESS_SHIM_SOURCE)
            env_b64 = Base64.strict_encode64(Names.render_platform_env(platform_env))
            'mkdir -p /etc/mol ' \
              "&& printf %s '#{shim_b64}' | base64 -d > #{SPRITES_ACCESS_SHIM_PATH} " \
              "&& printf %s '#{env_b64}' | base64 -d > /etc/mol/env"
          end
        end
      end
    end
  end
end
