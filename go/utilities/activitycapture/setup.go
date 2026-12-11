// Package activitycapture wires the application's outbound bonds to an activity sink.
package activitycapture

import (
	"errors"
	"os"

	httpactivity "github.com/molecule-dev/molecule/go/bonds/activity/http"
	channelcapture "github.com/molecule-dev/molecule/go/bonds/channel/capture"
	emailcapture "github.com/molecule-dev/molecule/go/bonds/emails/capture"
	pushcapture "github.com/molecule-dev/molecule/go/bonds/pushnotifications/capture"
	smscapture "github.com/molecule-dev/molecule/go/bonds/sms/capture"
	webhookcapture "github.com/molecule-dev/molecule/go/bonds/webhook/capture"
	"github.com/molecule-dev/molecule/go/core/activity"
	"github.com/molecule-dev/molecule/go/core/channel"
	"github.com/molecule-dev/molecule/go/core/emails"
	"github.com/molecule-dev/molecule/go/core/logger"
	"github.com/molecule-dev/molecule/go/core/pushnotifications"
	"github.com/molecule-dev/molecule/go/core/sms"
	"github.com/molecule-dev/molecule/go/core/webhook"
	"github.com/molecule-dev/molecule/go/infrastructure/bond"
)

type Config struct {
	HTTP           httpactivity.Config
	Sink           activity.Sink
	Mode           string
	IncludePayload bool
}

// Setup can run after the regular bonds are registered at application startup.
// A configured sink intercepts sends unless the selected mode is "tee".
func Setup(registry *bond.Registry, config Config) error {
	if registry == nil {
		return errors.New("activity capture: application registry is required")
	}
	sink := config.Sink
	if sink == nil {
		enabled, err := httpactivity.Enabled(config.HTTP)
		if err != nil || !enabled {
			return err
		}
		if config.HTTP.Logger == nil {
			config.HTTP.Logger, _ = bond.Get[logger.Logger](registry, logger.Category)
		}
		sink = httpactivity.New(config.HTTP)
	}
	if err := activity.SetSink(registry, sink); err != nil {
		return err
	}
	mode := config.Mode
	if mode == "" {
		mode = os.Getenv("MOLECULE_ACTIVITY_MODE")
	}
	tee := mode == "tee"
	include := config.IncludePayload
	if err := install[emails.Transport, *emailcapture.Provider](registry, emails.Category, tee, func(delegate emails.Transport) emails.Transport {
		return emailcapture.New(emailcapture.Config{Sink: sink, Delegate: delegate, IncludePayload: include, Registry: registry})
	}); err != nil {
		return err
	}
	if err := install[sms.Provider, *smscapture.Provider](registry, sms.Category, tee, func(delegate sms.Provider) sms.Provider {
		return smscapture.New(smscapture.Config{Sink: sink, Delegate: delegate, IncludePayload: include})
	}); err != nil {
		return err
	}
	if err := install[pushnotifications.Provider, *pushcapture.Provider](registry, pushnotifications.Category, tee, func(delegate pushnotifications.Provider) pushnotifications.Provider {
		return pushcapture.New(pushcapture.Config{Sink: sink, Delegate: delegate, IncludePayload: include})
	}); err != nil {
		return err
	}
	if err := install[webhook.Provider, *webhookcapture.Provider](registry, webhook.Category, tee, func(delegate webhook.Provider) webhook.Provider {
		return webhookcapture.New(webhookcapture.Config{Sink: sink, Delegate: delegate, IncludePayload: include})
	}); err != nil {
		return err
	}
	return install[channel.Provider, *channelcapture.Provider](registry, channel.Category, tee, func(delegate channel.Provider) channel.Provider {
		return channelcapture.New(channelcapture.Config{Sink: sink, Delegate: delegate, IncludePayload: include})
	})
}

func install[Provider, Wrapper any](registry *bond.Registry, category string, tee bool, wrap func(Provider) Provider) error {
	current, ok := bond.Get[Provider](registry, category)
	if !ok {
		return nil
	}
	if _, wrapped := any(current).(Wrapper); wrapped {
		if capture, ok := any(current).(interface{ RecordsActivity() bool }); !ok || capture.RecordsActivity() {
			return nil
		}
	}
	if !tee {
		var empty Provider
		current = empty
	}
	return bond.Replace(registry, category, wrap(current))
}
