package mockserver

// Fixture data pools mirror the TypeScript semantic generator.
var (
	fixtureFirstNames = []string{
		"Emma", "Liam", "Olivia", "Noah", "Ava",
		"James", "Sophia", "William", "Isabella", "Benjamin",
		"Mia", "Lucas", "Charlotte", "Henry", "Amelia",
		"Alexander", "Harper", "Daniel", "Evelyn", "Michael",
	}
	fixtureLastNames = []string{
		"Smith", "Johnson", "Williams", "Brown", "Jones",
		"Garcia", "Miller", "Davis", "Rodriguez", "Martinez",
		"Anderson", "Taylor", "Thomas", "Jackson", "White",
		"Harris", "Clark", "Lewis", "Robinson", "Walker",
	}
	fixtureEmailDomains = []string{
		"mail.example.invalid", "work.example.invalid", "home.example.invalid", "team.example.invalid", "test.example.invalid",
	}
	fixtureMerchantNames = []string{
		"Whole Foods Market", "Target", "Amazon.com", "Starbucks", "Costco",
		"Trader Joes", "Walmart Supercenter", "Shell Gas Station", "CVS Pharmacy", "Uber Eats",
		"Netflix", "Spotify Premium", "Apple Store", "Home Depot", "Chipotle Mexican Grill",
		"DoorDash", "Safeway", "Verizon Wireless", "Delta Air Lines", "Nordstrom",
		"REI Co-op", "Petco", "IKEA", "Sephora", "Nike.com",
		"Lyft", "AT&T", "United Airlines", "Panera Bread", "Best Buy",
	}
	fixtureCategoryNames = []string{
		"Groceries", "Dining", "Transportation", "Entertainment", "Shopping",
		"Utilities", "Healthcare", "Education", "Travel", "Insurance",
		"Housing", "Personal Care", "Gifts", "Subscriptions", "Fitness",
	}
	fixtureInstitutionNames = []string{
		"Chase", "Bank of America", "Wells Fargo", "Citibank", "US Bank",
		"Capital One", "TD Bank", "PNC Bank", "Ally Bank", "Marcus by Goldman Sachs",
		"American Express", "Discover", "Fidelity", "Vanguard", "Charles Schwab",
	}
	fixtureColors = []string{
		"#3B82F6", "#EF4444", "#10B981", "#F59E0B", "#8B5CF6",
		"#EC4899", "#06B6D4", "#F97316", "#6366F1", "#14B8A6",
	}
	fixtureIcons = []string{
		"wallet", "credit-card", "bank", "piggy-bank", "chart-line",
		"receipt", "shopping-cart", "home", "car", "utensils",
		"film", "music", "book", "heart", "gift",
	}
	fixtureProductAdjectives = []string{
		"Premium", "Classic", "Ultra", "Pro", "Essential",
		"Deluxe", "Vintage", "Modern", "Artisan", "Organic",
		"Handcrafted",
	}
	fixtureProductNouns = []string{
		"Headphones", "Backpack", "Watch", "Notebook", "Sneakers",
		"Sunglasses", "Wallet", "Mug", "Candle", "Blanket",
		"Jacket", "T-Shirt", "Hat", "Scarf", "Gloves",
	}
	fixtureReviewTitles = []string{
		"Absolutely love it!", "Great quality", "Worth every penny", "Exceeded expectations", "Good but not perfect",
		"Solid purchase", "Highly recommend", "Pretty decent", "Amazing craftsmanship", "Perfect gift",
	}
	fixtureStreetNames = []string{
		"Main St", "Oak Ave", "Maple Dr", "Cedar Ln", "Elm St",
		"Park Blvd", "Washington Ave", "Lake Dr", "Hill Rd", "River Way",
	}
	fixtureCities = []string{
		"San Francisco", "New York", "Austin", "Denver", "Portland",
		"Seattle", "Chicago", "Boston", "Nashville", "Miami",
	}
	fixtureStates = []string{
		"CA", "NY", "TX", "CO", "OR",
		"WA", "IL", "MA", "TN", "FL",
	}
	fixtureCountries = []string{
		"US", "CA", "GB", "DE", "FR",
		"AU", "JP",
	}
	fixtureNotes = []string{
		"Regular monthly payment", "One-time purchase", "Recurring subscription", "Reimbursable expense", "Shared with roommate",
		"Tax deductible", "Business expense", "Auto-pay enrolled", "", "",
	}
	fixtureSkus = []string{
		"SKU-001", "SKU-002", "SKU-003", "SKU-004", "SKU-005",
		"SKU-006", "SKU-007", "SKU-008", "SKU-009", "SKU-010",
	}
	fixtureTags = []string{
		"new", "sale", "popular", "limited", "bestseller",
		"eco-friendly", "handmade", "premium", "organic", "vegan",
	}
)
