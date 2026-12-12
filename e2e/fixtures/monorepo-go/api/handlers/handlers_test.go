package handlers

import "testing"

func TestStatus(t *testing.T) {
	if Status() != "ok" {
		t.Fatal("status")
	}
}

func TestFailsOnPurpose(t *testing.T) {
	t.Fatal("api fails on purpose")
}
