package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"

	"github.com/molecule-dev/molecule/go/bonds/paracrine/file"
)

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	lines, err := file.RunCLI(ctx, os.Args[1:], file.Config{})
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		if errors.Is(err, file.ErrUsage) {
			os.Exit(2)
		}
		os.Exit(1)
	}
	for _, line := range lines {
		fmt.Println(line)
	}
}
