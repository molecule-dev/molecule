package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/molecule-dev/molecule/go/testing/mockserver"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string, output, diagnostics io.Writer) error {
	flags := flag.NewFlagSet("mock-server", flag.ContinueOnError)
	flags.SetOutput(diagnostics)
	var config mockserver.Config
	var state string
	var delay float64
	flags.StringVar(&config.AppType, "app", "", "App type with fixtures in the Molecule workspace")
	flags.StringVar(&config.AppType, "a", "", "Alias for --app")
	flags.StringVar(&config.FixturesPath, "fixtures-path", "", "Directory of JSON fixture files")
	flags.StringVar(&config.FixturesPath, "fixtures", "", "Alias for --fixtures-path")
	flags.IntVar(&config.Port, "port", 4000, "HTTP port, or 0 to have the OS choose one")
	flags.IntVar(&config.Port, "p", 4000, "Alias for --port")
	flags.StringVar(&state, "state", "success", "Default state: success, empty, error, or unauthorized")
	flags.StringVar(&state, "s", "success", "Alias for --state")
	flags.Float64Var(&delay, "delay", 0, "Default response delay in milliseconds")
	flags.Float64Var(&delay, "d", 0, "Alias for --delay")
	flags.StringVar(&config.Host, "host", "127.0.0.1", "Address to bind")
	if err := flags.Parse(args); errors.Is(err, flag.ErrHelp) {
		return nil
	} else if err != nil {
		return err
	}
	if flags.NArg() != 0 || config.Port < 0 || config.Port > 65535 || math.IsNaN(delay) || math.IsInf(delay, 0) || delay < 0 {
		return errors.New("mock server: invalid port, delay, or argument")
	}
	config.Default = mockserver.State{Name: mockserver.StateName(state),
		Delay: time.Duration(min(delay, float64(mockserver.MaxMockDelay/time.Millisecond)) * float64(time.Millisecond))}
	if config.FixturesPath == "" {
		path, err := mockserver.ResolveFixturesPath(config.AppType, "")
		if err != nil {
			return err
		}
		config.FixturesPath = path
	}
	if config.AppType == "" {
		config.AppType = "custom"
	}
	server, err := mockserver.Start(ctx, config)
	if err != nil {
		return err
	}
	_, writeErr := fmt.Fprintln(output, server.URL)
	if writeErr == nil {
		<-ctx.Done()
	}
	shutdown, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	return errors.Join(writeErr, server.Close(shutdown))
}
