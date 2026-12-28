package input

import (
	"strconv"
	"testing"
)

func TestLookupKeyMapsMinusPlusEqualsAndPunctuation(t *testing.T) {
	cases := []struct {
		name string
		vk   uint16
		r    rune
	}{
		{"-", vkOemMinus, '-'},
		{"_", vkOemMinus, '_'},
		{"=", vkOemPlus, '='},
		{"+", vkOemPlus, '+'},
		{"[", vkOem4, '['},
		{"{", vkOem4, '{'},
		{"]", vkOem6, ']'},
		{"}", vkOem6, '}'},
		{"\\", vkOem5, '\\'},
		{"|", vkOem5, '|'},
		{";", vkOem1, ';'},
		{":", vkOem1, ':'},
		{"'", vkOem7, '\''},
		{"\"", vkOem7, '"'},
		{",", vkOemComma, ','},
		{"<", vkOemComma, '<'},
		{".", vkOemPeriod, '.'},
		{">", vkOemPeriod, '>'},
		{"/", vkOem2, '/'},
		{"?", vkOem2, '?'},
		{"`", vkOem3, '`'},
		{"~", vkOem3, '~'},
		{"!", '1', '!'},
		{"@", '2', '@'},
		{"#", '3', '#'},
		{"$", '4', '$'},
		{"%", '5', '%'},
		{"^", '6', '^'},
		{"&", '7', '&'},
		{"*", '8', '*'},
		{"(", '9', '('},
		{")", '0', ')'},
	}
	for _, item := range cases {
		got := LookupKey(item.name)
		if got.VK != item.vk {
			t.Fatalf("%q vk=%#x want %#x", item.name, got.VK, item.vk)
		}
		if got.Rune != item.r {
			t.Fatalf("%q rune=%q want %q", item.name, got.Rune, item.r)
		}
		if !got.PreferUnicode {
			t.Fatalf("%q should prefer Unicode injection", item.name)
		}
	}
}

func TestLookupKeyMapsFunctionAndNavigationKeys(t *testing.T) {
	for i := 1; i <= 12; i++ {
		name := "F" + strconv.Itoa(i)
		got := LookupKey(name)
		want := uint16(vkF1 + i - 1)
		if got.VK != want {
			t.Fatalf("%s vk=%#x want %#x", name, got.VK, want)
		}
		if got.PreferUnicode {
			t.Fatalf("%s must use a virtual-key, not Unicode", name)
		}
	}
	nav := map[string]uint16{
		"Home":        vkHome,
		"End":         vkEnd,
		"PageUp":      vkPrior,
		"PageDown":    vkNext,
		"Insert":      vkInsert,
		"CapsLock":    vkCapital,
		"PrintScreen": vkSnapshot,
		"Pause":       vkPause,
		"ArrowLeft":   vkLeft,
		"Delete":      vkDelete,
		"Enter":       vkReturn,
	}
	for name, vk := range nav {
		got := LookupKey(name)
		if got.VK != vk {
			t.Fatalf("%s vk=%#x want %#x", name, got.VK, vk)
		}
	}
}

func TestLookupKeyKeepsLettersAndDigitsOnVirtualKeys(t *testing.T) {
	if LookupKey("a").VK != 'A' || LookupKey("Z").VK != 'Z' {
		t.Fatal("letters must stay on VK codes for shortcuts")
	}
	if LookupKey("5").VK != '5' {
		t.Fatal("digits must stay on VK codes")
	}
	if LookupKey("-").VK == 0 || LookupKey("+").VK == 0 || LookupKey("=").VK == 0 {
		t.Fatal("minus, plus, and equals must resolve")
	}
	if vkFromName("F12") != vkF1+11 {
		t.Fatalf("vkFromName F12=%#x", vkFromName("F12"))
	}
}
