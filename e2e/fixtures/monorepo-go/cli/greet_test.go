package cli

import "testing"

func TestGreet(t *testing.T) {
	if Greet("Ada") != "Hello, Ada" {
		t.Fatal(Greet("Ada"))
	}
}
