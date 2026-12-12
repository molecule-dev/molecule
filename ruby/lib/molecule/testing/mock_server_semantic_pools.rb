# frozen_string_literal: true

module Molecule
  module Testing
    module MockServer
      # Static realistic data pools for semantic fixture field generation.
      module SemanticPools
        FIRST_NAMES = %w[
          Emma Liam Olivia Noah Ava James Sophia William Isabella Benjamin
          Mia Lucas Charlotte Henry Amelia Alexander Harper Daniel Evelyn Michael
        ].freeze

        LAST_NAMES = %w[
          Smith Johnson Williams Brown Jones Garcia Miller Davis Rodriguez Martinez
          Anderson Taylor Thomas Jackson White Harris Clark Lewis Robinson Walker
        ].freeze

        EMAIL_DOMAINS = %w[gmail.com outlook.com yahoo.com icloud.com protonmail.com].freeze

        MERCHANT_NAMES = [
          'Whole Foods Market', 'Target', 'Amazon.com', 'Starbucks', 'Costco', 'Trader Joes',
          'Walmart Supercenter', 'Shell Gas Station', 'CVS Pharmacy', 'Uber Eats', 'Netflix',
          'Spotify Premium', 'Apple Store', 'Home Depot', 'Chipotle Mexican Grill', 'DoorDash',
          'Safeway', 'Verizon Wireless', 'Delta Air Lines', 'Nordstrom', 'REI Co-op', 'Petco',
          'IKEA', 'Sephora', 'Nike.com', 'Lyft', 'AT&T', 'United Airlines', 'Panera Bread', 'Best Buy'
        ].freeze

        CATEGORY_NAMES = [
          'Groceries', 'Dining', 'Transportation', 'Entertainment', 'Shopping', 'Utilities',
          'Healthcare', 'Education', 'Travel', 'Insurance', 'Housing', 'Personal Care',
          'Gifts', 'Subscriptions', 'Fitness'
        ].freeze

        INSTITUTION_NAMES = [
          'Chase', 'Bank of America', 'Wells Fargo', 'Citibank', 'US Bank', 'Capital One',
          'TD Bank', 'PNC Bank', 'Ally Bank', 'Marcus by Goldman Sachs', 'American Express',
          'Discover', 'Fidelity', 'Vanguard', 'Charles Schwab'
        ].freeze

        COLORS = %w[
          #3B82F6 #EF4444 #10B981 #F59E0B #8B5CF6 #EC4899 #06B6D4 #F97316 #6366F1 #14B8A6
        ].freeze

        ICONS = %w[
          wallet credit-card bank piggy-bank chart-line receipt shopping-cart home car
          utensils film music book heart gift
        ].freeze

        PRODUCT_ADJECTIVES = %w[
          Premium Classic Ultra Pro Essential Deluxe Vintage Modern Artisan Organic Handcrafted
        ].freeze

        PRODUCT_NOUNS = %w[
          Headphones Backpack Watch Notebook Sneakers Sunglasses Wallet Mug Candle
          Blanket Jacket T-Shirt Hat Scarf Gloves
        ].freeze

        REVIEW_TITLES = [
          'Absolutely love it!', 'Great quality', 'Worth every penny', 'Exceeded expectations',
          'Good but not perfect', 'Solid purchase', 'Highly recommend', 'Pretty decent',
          'Amazing craftsmanship', 'Perfect gift'
        ].freeze

        STREET_NAMES = [
          'Main St', 'Oak Ave', 'Maple Dr', 'Cedar Ln', 'Elm St',
          'Park Blvd', 'Washington Ave', 'Lake Dr', 'Hill Rd', 'River Way'
        ].freeze

        CITIES = [
          'San Francisco', 'New York', 'Austin', 'Denver', 'Portland',
          'Seattle', 'Chicago', 'Boston', 'Nashville', 'Miami'
        ].freeze

        STATES = %w[CA NY TX CO OR WA IL MA TN FL].freeze
        COUNTRIES = %w[US CA GB DE FR AU JP].freeze

        NOTES = [
          'Regular monthly payment', 'One-time purchase', 'Recurring subscription',
          'Reimbursable expense', 'Shared with roommate', 'Tax deductible',
          'Business expense', 'Auto-pay enrolled', '', ''
        ].freeze

        SKUS = (1..10).map { |num| format('SKU-%03d', num) }.freeze

        TAGS = %w[new sale popular limited bestseller eco-friendly handmade premium organic vegan].freeze

        SENTENCES = [
          'Really impressed with the quality and attention to detail.',
          'Works exactly as described. Would buy again.',
          'Good value for the price. Shipping was fast too.',
          'This has become an essential part of my daily routine.',
          'The materials feel premium and durable.'
        ].freeze

        REASONS = %w[adjustment restock return initial correction].freeze
        ACCOUNT_TYPES = %w[checking savings credit investment].freeze
      end
    end
  end
end
