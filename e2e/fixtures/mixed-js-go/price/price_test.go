package price

import "testing"

func TestWithTax(t *testing.T) {
	if WithTax(100) != 110 {
		t.Fatal("100 + 10%")
	}
}

func TestZero(t *testing.T) {
	if WithTax(0) != 0 {
		t.Fatal("0")
	}
}
