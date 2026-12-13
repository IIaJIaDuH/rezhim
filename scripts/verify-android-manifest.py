"""Check the APK's merged manifest, not just the app's source declarations."""

import sys
from xml.etree import ElementTree as ET

ANDROID = "{http://schemas.android.com/apk/res/android}"
EXPECTED = {"android.permission." + name for name in (
    "CAMERA", "INTERNET", "POST_NOTIFICATIONS", "SCHEDULE_EXACT_ALARM",
    "RECEIVE_BOOT_COMPLETED", "WAKE_LOCK",
)}


def verify(root):
    package = root.get("package")
    if package not in {"ru.zoz.rezhim", "ru.zoz.rezhim.debug"}:
        raise ValueError("Unexpected Rezhim package")
    requested = {
        node.attrib[ANDROID + "name"] for node in root
        if node.tag == "uses-permission" or node.tag.startswith("uses-permission-sdk-")
    }
    # AndroidX declares this app-private signature permission for its receivers.
    optional = {package + ".DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION"}
    unexpected = requested - EXPECTED - optional
    missing = EXPECTED - requested
    if unexpected or missing:
        raise ValueError(f"Unexpected permissions: {sorted(unexpected)}; missing: {sorted(missing)}")
    print("Verified APK permissions:", ", ".join(sorted(requested)))


if __name__ == "__main__":
    verify(ET.parse(sys.argv[1]).getroot())
