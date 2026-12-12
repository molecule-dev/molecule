# frozen_string_literal: true

require 'rails'
require_relative '../molecule'
require_relative 'engine'
require_relative 'rails/database'
require_relative 'rails/tokens'
require_relative 'rails/presence'
require_relative 'rails/base_controller'
require_relative 'rails/users_controller'
require_relative 'rails/recovery_controller'
require_relative 'rails/factor_controller'
require_relative 'rails/comments_controller'

Molecule::Engine.routes.append do
  get '/realtime', to: ->(env) { Molecule::Bond.require(:realtime).call(env) }
  post '/users', to: 'molecule/users#create'
  post '/users/log-in', to: 'molecule/users#login'
  post '/users/forgot-password', to: 'molecule/recovery#forgot'
  post '/users/reset-password', to: 'molecule/recovery#reset'
  post '/users/:id/verify-two-factor', to: 'molecule/factor#verify'
  post '/users/logout', to: 'molecule/users#logout'
  get '/users/:id', to: 'molecule/users#show'
  patch '/users/:id', to: 'molecule/users#update'
  patch '/users/:id/password', to: 'molecule/users#password'
  delete '/users/:id', to: 'molecule/users#destroy'
  get '/:type/:target/comments', to: 'molecule/comments#index'
  get '/:type/:target/comments/count', to: 'molecule/comments#count'
  post '/:type/:target/comments', to: 'molecule/comments#create'
  get '/comments/:id', to: 'molecule/comments#show'
  put '/comments/:id', to: 'molecule/comments#update'
  delete '/comments/:id', to: 'molecule/comments#destroy'
end
