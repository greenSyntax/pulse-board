// Command pulse is the Pulse server and its small admin CLI.
package main

import (
	"context"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"

	"pulse/internal/pulse"
)

const usage = `usage:
  pulse serve
  pulse create-project <name> [timezone]
  pulse create-key <project-id> read
  pulse create-key <project-id> write <ios|android|web|desktop|backend> <name>`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:]); err != nil {
		slog.Error(err.Error())
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	if len(args) == 0 {
		args = []string{"serve"}
	}
	db, err := pulse.Connect(ctx, os.Getenv("DATABASE_URL"))
	if err != nil {
		return err
	}
	defer db.Close()

	switch {
	case args[0] == "serve":
		return pulse.Serve(ctx, db)
	case args[0] == "create-project" && len(args) >= 2:
		tz := "UTC"
		if len(args) > 2 {
			tz = args[2]
		}
		id, err := pulse.CreateProject(ctx, db, args[1], tz)
		if err == nil {
			fmt.Printf("project %d created\n", id)
		}
		return err
	case args[0] == "create-key" && len(args) >= 3:
		project, err := strconv.Atoi(args[1])
		if err != nil {
			return fmt.Errorf("project id must be a number")
		}
		var platform, name string
		if args[2] == "write" {
			if len(args) < 5 {
				return fmt.Errorf("%s", usage)
			}
			platform, name = args[3], args[4]
		}
		key, err := pulse.CreateKey(ctx, db, project, args[2], platform, name)
		if err == nil {
			fmt.Println(key)
			fmt.Fprintln(os.Stderr, "Save this key now: only its hash is stored.")
		}
		return err
	}
	return fmt.Errorf("%s", usage)
}
