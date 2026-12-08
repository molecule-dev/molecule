package mockserver

import "testing"

func TestFixtureSeedMatchesTypeScript(t *testing.T) {
	// This sequence comes from packages/api/testing/mock-server/src/fixtures/seed.ts.
	seed := SeedFromPath("go-app🧪", "/api/gö-条目")
	if seed != 3051075033 {
		t.Fatalf("the UTF-16 fixture seed differed: %d", seed)
	}
	random := SeededRandom(seed)
	if first, second := random(), random(); first != 0.39244290767237544 || second != 0.9337112093344331 {
		t.Fatalf("the Mulberry32 sequence differed: %v, %v", first, second)
	}
	if integer, dollars := SeededInt(random, -5, 9), SeededDollars(random, 3, 40); integer != 6 || dollars != 16.28 {
		t.Fatalf("the numeric fixtures differed: %d, %v", integer, dollars)
	}
	const iso = "2006-01-02T15:04:05.000Z"
	if actual := SeededRecentDate(random, 90).Format(iso); actual != "2026-01-02T12:00:00.000Z" {
		t.Fatalf("the recent date fixture differed: %s", actual)
	}
	if actual := SeededUUID(random); actual != "412cec73-c8a4-4c63-42df-688811f409b1" {
		t.Fatalf("the identifier fixture differed: %s", actual)
	}
	if actual := SeededFutureDate(random, 365).Format(iso); actual != "2027-03-29T12:00:00.000Z" {
		t.Fatalf("the future date fixture differed: %s", actual)
	}
	if _, found := SeededPick(random, []string(nil)); found {
		t.Fatal("the fixture generator chose an item from an empty set")
	}
}
