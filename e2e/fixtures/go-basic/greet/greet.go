package greet

import "strings"

// Hello greets a name.
func Hello(name string) string {
	return "Hello, " + strings.TrimSpace(name)
}
