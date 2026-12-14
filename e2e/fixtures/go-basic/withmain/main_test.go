package withmain

import (
	"fmt"
	"os"
	"testing"
)

var ready bool

func TestMain(m *testing.M) {
	fmt.Println("setting up withmain")
	ready = true
	os.Exit(m.Run())
}

func TestReady(t *testing.T) {
	if !ready {
		t.Fatal("TestMain did not run")
	}
}
