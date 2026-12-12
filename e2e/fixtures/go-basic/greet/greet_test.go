package greet_test

import (
	"testing"

	"example.com/gobasic/greet"
)

func TestHello(t *testing.T) {
	if got := greet.Hello(" Go "); got != "Hello, Go" {
		t.Errorf("got %q", got)
	}
}
