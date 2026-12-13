package s

// First is covered by two test packages (tests/s1, tests/s2).
func First() string {
	return "first"
}

// Second is covered by tests/s1 only.
func Second() string {
	return "second"
}
