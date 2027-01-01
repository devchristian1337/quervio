#!/usr/bin/python3
"""A real key press and click in the middle of the screen, from the compositor.

Wayland gives the clipboard only to the window with the keyboard focus, after the
user has clicked or typed. A headless compositor has no keyboard to focus with,
and WebDriver's events never leave WebKit, so mutter does not count them.
"""
import sys
import time

from gi.repository import Gio, GLib

NAME = "org.gnome.Mutter.RemoteDesktop"
LEFT_BUTTON = 0x110
LEFT_SHIFT = 42
bus = Gio.bus_get_sync(Gio.BusType.SESSION)


def call(path, interface, method, arguments=None):
    return bus.call_sync(NAME, path, interface, method, arguments, None, Gio.DBusCallFlags.NONE, 10000, None)


session = call("/org/gnome/Mutter/RemoteDesktop", NAME, "CreateSession").unpack()[0]
call(session, NAME + ".Session", "Start")
# Shift alone: it types nothing, and gives the compositor a keyboard.
for pressed in (True, False):
    call(session, NAME + ".Session", "NotifyKeyboardKeycode", GLib.Variant("(ub)", (LEFT_SHIFT, pressed)))
    time.sleep(0.2)
# From any position: to the top left corner, then into the 1600x1000 screen.
for x, y in ((-5000, -5000), (800, 500)):
    call(session, NAME + ".Session", "NotifyPointerMotionRelative", GLib.Variant("(dd)", (x, y)))
    time.sleep(0.2)
for pressed in (True, False):
    call(session, NAME + ".Session", "NotifyPointerButton", GLib.Variant("(ib)", (LEFT_BUTTON, pressed)))
    time.sleep(0.2)
# The keyboard and the focus go with this process: wait to be told.
print("ready", flush=True)
sys.stdin.read()
