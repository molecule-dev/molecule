// Package password defines password hashing and verification.
package password

// Category is the password provider bond category.
const Category = "password"

// Provider creates salted password hashes and verifies them.
type Provider interface {
	Hash(password string) (string, error)
	Compare(password, hash string) (bool, error)
}
