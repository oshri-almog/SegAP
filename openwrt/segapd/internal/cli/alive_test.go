package cli

import "testing"

func TestAliveIsPassedOnAtMostOnceASecond(t *testing.T) {
	n := 0
	alive := (&App{Alive: func() { n++ }}).alive()
	for i := 0; i < 100; i++ {
		alive()
	}
	if n != 1 {
		t.Fatalf("%d signs of life at once", n)
	}
}
