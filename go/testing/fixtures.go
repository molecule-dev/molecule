package testkit

import "time"

type UserFixture struct {
	ID        string  `json:"id"`
	Username  string  `json:"username"`
	Email     *string `json:"email"`
	Name      *string `json:"name"`
	CreatedAt string  `json:"createdAt"`
	UpdatedAt string  `json:"updatedAt"`
}

type DeviceFixture struct {
	ID        string `json:"id"`
	UserID    string `json:"userId"`
	Platform  string `json:"platform"`
	CreatedAt string `json:"createdAt"`
	UpdatedAt string `json:"updatedAt"`
}

type SessionFixture struct {
	UserID    string `json:"userId"`
	DeviceID  string `json:"deviceId"`
	Token     string `json:"token"`
	ExpiresAt string `json:"expiresAt"`
}

type Fixtures struct{ Clock func() time.Time }

func timestamp(t time.Time) string { return t.UTC().Format("2006-01-02T15:04:05.000Z") }
func (f Fixtures) now() time.Time {
	if f.Clock != nil {
		return f.Clock()
	}
	return time.Now()
}

func (f Fixtures) User(overrides UserFixture) UserFixture {
	now := timestamp(f.now())
	if overrides.ID == "" {
		overrides.ID = RandomUUID()
	}
	if overrides.Username == "" {
		overrides.Username = "go-user-" + RandomString(8)
	}
	if overrides.Email == nil {
		value := RandomEmail()
		overrides.Email = &value
	}
	if overrides.CreatedAt == "" {
		overrides.CreatedAt = now
	}
	if overrides.UpdatedAt == "" {
		overrides.UpdatedAt = now
	}
	return overrides
}

func (f Fixtures) Device(overrides DeviceFixture) DeviceFixture {
	now := timestamp(f.now())
	if overrides.ID == "" {
		overrides.ID = RandomUUID()
	}
	if overrides.UserID == "" {
		overrides.UserID = RandomUUID()
	}
	if overrides.Platform == "" {
		overrides.Platform = "web"
	}
	if overrides.CreatedAt == "" {
		overrides.CreatedAt = now
	}
	if overrides.UpdatedAt == "" {
		overrides.UpdatedAt = now
	}
	return overrides
}

func (f Fixtures) Session(overrides SessionFixture) SessionFixture {
	if overrides.UserID == "" {
		overrides.UserID = RandomUUID()
	}
	if overrides.DeviceID == "" {
		overrides.DeviceID = RandomUUID()
	}
	if overrides.Token == "" {
		overrides.Token = "go-test-token-" + RandomString(26)
	}
	if overrides.ExpiresAt == "" {
		overrides.ExpiresAt = timestamp(f.now().AddDate(0, 0, 7))
	}
	return overrides
}
